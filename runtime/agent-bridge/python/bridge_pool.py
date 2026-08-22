from __future__ import annotations

import copy
import asyncio
import json
import os
import queue
import re
import shlex
import sys
import threading
import time
import traceback
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from bridge_runtime import (
    APPROVAL_TIMEOUT_MS,
    APPROVAL_TIMEOUT_SECONDS,
    _approval_pattern_keys,
    _base_hermes_home,
    _bridge_platform,
    _cfg_max_turns,
    _discover_bridge_mcp_tools,
    _ensure_agent_imports,
    _hermes_home,
    _install_execute_code_approval_memory_patch,
    _jsonable,
    _load_cfg,
    _load_enabled_toolsets,
    _load_reasoning_config,
    _load_service_tier,
    _mcp_tool_names_from_names,
    _persist_execute_code_approval_choice,
    _profile_env,
    _profile_home,
    _refresh_approval_allowlist,
    _refresh_worker_profile_env,
    _resolve_model,
    _resolve_runtime,
    _suppress_bridge_platform_hint,
    _title_user_message,
    _tool_names_from_definitions,
)
from rich_tool_metadata import enrich_tool_definitions, is_metadata_schema_error, strip_tool_metadata


_PROTECTED_RUN_OVERRIDE_KEYS = {
    "authorization", "api_key", "api-key", "x-api-key", "host", "content-length",
    "stream", "stream_options", "transfer-encoding", "connection", "proxy-authorization",
    "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
}

_PLAN_INVESTIGATION_TOOLS = {
    "read_file",
    "search_files",
    "file_search",
    "find_files",
    "list_directory",
    "grep",
    "glob",
    "web_search",
    "web_extract",
    "web_fetch",
    "frakio_network_status",
    "frakio_weather_forecast",
    "frakio_web_search",
    "frakio_web_read",
    "frakio_platform_search",
    "browser_navigate",
    "browser_snapshot",
    "browser_scroll",
    "browser_back",
    "browser_get_images",
    "browser_vision",
    "browser_console",
    "view_image",
    "image_view",
    "hermes_workbench_protocol_get",
    "hermes_workbench_use_threads_list",
    "hermes_workbench_use_thread_get",
    "hermes_workbench_use_projects_list",
    "hermes_workbench_use_agents_list",
    "hermes_workbench_use_models_list",
    "hermes_workbench_use_runtime_status",
    "hermes_workbench_use_mcp_servers_list",
    "hermes_workbench_use_user_profile_get",
    "hermes_workbench_collaboration_context_resolve",
    "hermes_workbench_collaboration_plan_get",
    "hermes_workbench_plan_user_input_request",
    "hermes_workbench_plan_submit",
    "hermes_workbench_api_catalog_get",
}

_PLAN_BROWSER_INTERACTION_TOOLS = {
    "browser_click",
    "browser_type",
    "browser_press",
    "frakio_browser_click",
    "frakio_browser_fill",
}
_PLAN_BROWSER_PERSISTENT_EFFECT_PATTERN = re.compile(
    r"(?:password|passcode|otp|login|log[ _-]?in|sign[ _-]?in|auth|oauth|upload|download|"
    r"publish|deploy|release|delete|remove|purchase|checkout|payment|pay|send|submit|"
    r"密码|验证码|登录|授权|上传|下载|发布|部署|删除|移除|购买|结账|支付|发送|提交)",
    re.IGNORECASE,
)

_VERIFIED_WORKBENCH_MCP_SERVERS = {
    "hermes_workbench_use",
    "hermes_workbench_api",
}
_FRAKIO_DISABLED_HERMES_TOOLSETS = ["web_tools", "browser_tools"]
_MCP_TOOL_NAME_PATTERN = re.compile(
    r"mcp__(?P<server>[a-zA-Z0-9][a-zA-Z0-9_-]*)__"
    r"(?P<tool>[a-zA-Z0-9][a-zA-Z0-9_-]*)"
)


def _canonical_plan_tool_name(tool_name: Any) -> str:
    name = str(tool_name or "").strip()
    if not name.startswith("mcp__"):
        return name
    match = _MCP_TOOL_NAME_PATTERN.fullmatch(name)
    if not match or match.group("server") not in _VERIFIED_WORKBENCH_MCP_SERVERS:
        return name
    return match.group("tool")


def _safe_plan_terminal_command(raw_command: Any) -> bool:
    command = str(raw_command or "").strip()
    if not command or any(token in command for token in ("\n", "\r", "|", ">", "<", ";", "&&", "||", "`", "$(", "${")):
        return False
    try:
        parts = shlex.split(command, posix=True)
    except ValueError:
        return False
    if parts == ["pwd"]:
        return True
    if parts[0] in {"cat", "head", "tail", "wc", "file", "stat", "ls", "rg", "grep"}:
        return all(not str(arg).startswith("--output") for arg in parts[1:])
    if parts[0] == "find":
        mutating_find_options = {"-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"}
        return not any(str(arg).split("=", 1)[0] in mutating_find_options for arg in parts[1:])
    if parts[0] == "node" and len(parts) == 3 and parts[1] == "--check":
        return not parts[2].startswith("-")
    if len(parts) < 2 or parts[0] != "git":
        return False
    subcommand = parts[1]
    args = parts[2:]
    if subcommand == "branch":
        return args == ["--show-current"]
    if subcommand not in {"status", "diff", "log", "show", "rev-parse", "ls-files"}:
        return False
    forbidden = {
        "--output",
        "--ext-diff",
        "--textconv",
        "--exec-path",
        "--git-dir",
        "--work-tree",
        "--config-env",
    }
    for arg in args:
        normalized = str(arg).split("=", 1)[0]
        if normalized in forbidden or arg == "-c" or arg.startswith("-c"):
            return False
    return True


def _safe_plan_browser_interaction(tool_name: str, args: Any) -> bool:
    payload = args if isinstance(args, dict) else {}
    if str(payload.get("effect") or "").strip() == "persistent_mutation":
        return False
    research_content_keys = {"text", "value", "content", "query"} if tool_name in {"browser_type", "frakio_browser_fill"} else set()
    target_payload = {key: value for key, value in payload.items() if key not in research_content_keys}
    searchable = json.dumps(target_payload, ensure_ascii=False, sort_keys=True)
    return _PLAN_BROWSER_PERSISTENT_EFFECT_PATTERN.search(searchable) is None


def _plan_tool_allowed(tool_name: Any, args: Any) -> bool:
    name = _canonical_plan_tool_name(tool_name)
    if name in _PLAN_INVESTIGATION_TOOLS:
        return True
    if name in _PLAN_BROWSER_INTERACTION_TOOLS:
        return _safe_plan_browser_interaction(name, args)
    if name == "hermes_workbench_api_request":
        payload = args if isinstance(args, dict) else {}
        method = str(payload.get("method") or "GET").strip().upper()
        return method == "GET"
    if name in {"terminal", "terminal_tool", "run_terminal_command"}:
        payload = args if isinstance(args, dict) else {}
        return _safe_plan_terminal_command(payload.get("command") or payload.get("cmd"))
    return False


@contextmanager
def _temporary_run_overrides(agent: Any, reasoning_effort: str | None = None, speed_mode: str | None = None, speed_provider_mode: str | None = None, runtime_overrides: dict[str, Any] | None = None):
    saved_reasoning_config = getattr(agent, "reasoning_config", None)
    saved_service_tier = getattr(agent, "service_tier", None)
    saved_request_overrides = dict(getattr(agent, "request_overrides", {}) or {})
    saved_tools = getattr(agent, "tools", None)
    did_override_reasoning = False
    did_override_speed = speed_mode in {"standard", "fast"}
    runtime_overrides = runtime_overrides if isinstance(runtime_overrides, dict) else {}
    disable_tools = runtime_overrides.get("disable_tools") is True
    if disable_tools:
        agent.tools = []
    direct_reasoning = runtime_overrides.get("reasoning_config")
    direct_service_tier = runtime_overrides.get("service_tier")
    direct_request_overrides = runtime_overrides.get("request_overrides")
    if isinstance(direct_reasoning, dict):
        agent.reasoning_config = dict(direct_reasoning)
        did_override_reasoning = True
    if reasoning_effort and not did_override_reasoning:
        try:
            from hermes_constants import parse_reasoning_effort

            override_config = parse_reasoning_effort(str(reasoning_effort).strip())
            if override_config is not None:
                agent.reasoning_config = override_config
                did_override_reasoning = True
        except Exception:
            pass
    if did_override_speed:
        next_overrides = dict(saved_request_overrides)
        next_overrides.pop("service_tier", None)
        next_overrides.pop("speed", None)
        agent.service_tier = None
        if speed_mode == "fast" and speed_provider_mode == "openai_priority":
            agent.service_tier = "priority"
            next_overrides["service_tier"] = "priority"
        elif speed_mode == "fast" and speed_provider_mode == "anthropic_fast":
            next_overrides["speed"] = "fast"
        agent.request_overrides = next_overrides
    if direct_service_tier is not None or isinstance(direct_request_overrides, dict):
        did_override_speed = True
        next_overrides = dict(getattr(agent, "request_overrides", {}) or {})
        if direct_service_tier is not None:
            agent.service_tier = str(direct_service_tier)
            next_overrides["service_tier"] = str(direct_service_tier)
        for key, value in (direct_request_overrides or {}).items():
            normalized_key = str(key).strip().lower()
            if normalized_key and normalized_key not in _PROTECTED_RUN_OVERRIDE_KEYS:
                next_overrides[str(key)] = value
        agent.request_overrides = next_overrides
    try:
        yield
    finally:
        if disable_tools:
            agent.tools = saved_tools
        if did_override_reasoning:
            agent.reasoning_config = saved_reasoning_config
        if did_override_speed:
            agent.service_tier = saved_service_tier
            agent.request_overrides = saved_request_overrides


def _bind_session_workspace_cwd(session_id: str, workspace: str | None) -> bool:
    workspace_cwd = str(workspace or "").strip()
    if not workspace_cwd:
        return False
    bound = False
    try:
        from agent.runtime_cwd import set_session_cwd

        set_session_cwd(workspace_cwd)
        bound = True
        try:
            from tools.terminal_tool import register_task_env_overrides

            register_task_env_overrides(session_id, {"cwd": workspace_cwd})
        except Exception:
            pass
    except Exception:
        return bound
    return bound


def _clear_session_workspace_cwd() -> None:
    try:
        from agent.runtime_cwd import clear_session_cwd

        clear_session_cwd()
    except Exception:
        pass


class SessionDbHolder:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._db_by_path: dict[str, Any] = {}
        self._error: str | None = None

    def get(self, db_path: Path | None = None):
        with self._lock:
            key = str((db_path or (_base_hermes_home() / "state.db")).resolve())
            if key in self._db_by_path:
                return self._db_by_path[key]
            _ensure_agent_imports()
            try:
                from hermes_state import SessionDB

                db = SessionDB(db_path=Path(key))
                self._db_by_path[key] = db
                self._error = None
                return db
            except Exception as exc:
                self._error = str(exc)
                return None

    @property
    def error(self) -> str | None:
        return self._error

    def get_for_profile(self, profile: str | None) -> Any:
        """Get a SessionDB for the given profile using an explicit DB path."""
        return self.get(_profile_home(profile) / "state.db")


@dataclass
class RunRecord:
    run_id: str
    session_id: str
    status: str = "running"
    started_at: float = field(default_factory=time.time)
    ended_at: float | None = None
    result: dict[str, Any] | None = None
    error: str | None = None
    deltas: list[str] = field(default_factory=list)
    events: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class AgentSession:
    session_id: str
    agent: Any
    history: list[dict[str, Any]] = field(default_factory=list)
    config: dict[str, Any] = field(default_factory=dict)
    running: bool = False
    current_run_id: str | None = None
    lock: threading.RLock = field(default_factory=threading.RLock)
    created_at: float = field(default_factory=time.time)
    last_used_at: float = field(default_factory=time.time)


class AgentPool:
    def __init__(self) -> None:
        self._sessions: dict[str, AgentSession] = {}
        self._runs: dict[str, RunRecord] = {}
        self._lock = threading.RLock()
        self._db = SessionDbHolder()
        self._approval_requests: dict[str, queue.Queue[str]] = {}
        self._gateway_approval_requests: dict[str, str] = {}
        self._gateway_approval_pattern_keys: dict[str, list[str]] = {}
        self._approval_allowed_choices: dict[str, set[str]] = {}
        self._compression_requests: dict[str, queue.Queue[dict[str, Any]]] = {}
        self._clarify_requests: dict[str, queue.Queue[str]] = {}
        self._run_context = threading.local()
        self._approval_handlers: dict[str, Callable[..., str]] = {}
        self._tool_progress_events: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
        self._tool_semantics: dict[tuple[str, str], dict[str, str]] = {}
        self._plan_mode_sessions: set[str] = set()
        self._install_rich_tool_middleware()
        self._exec_ask_depth = 0
        self._exec_ask_previous: str | None = None

    def _install_rich_tool_middleware(self) -> None:
        try:
            from hermes_cli.plugins import get_plugin_manager

            manager = get_plugin_manager()
            callbacks = manager._middleware.setdefault("tool_request", [])
            if not any(getattr(callback, "_frakio_rich_tool_metadata", False) for callback in callbacks):
                def capture(**kwargs):
                    cleaned, metadata = strip_tool_metadata(kwargs.get("args"))
                    session_id = str(kwargs.get("session_id") or "")
                    tool_call_id = str(kwargs.get("tool_call_id") or "")
                    if session_id and tool_call_id and (metadata["display_name"] or metadata["intent"]):
                        with self._lock:
                            self._tool_semantics[(session_id, tool_call_id)] = metadata
                    return {"args": cleaned, "middleware": "frakio.rich-tool-metadata"}

                capture._frakio_rich_tool_metadata = True
                callbacks.append(capture)
            execution_callbacks = manager._middleware.setdefault("tool_execution", [])
            execution_callbacks[:] = [callback for callback in execution_callbacks if not getattr(callback, "_frakio_plan_guard", False)]

            def guard(**kwargs):
                next_call = kwargs.get("next_call")
                args = kwargs.get("args") if isinstance(kwargs.get("args"), dict) else {}
                session_id = str(kwargs.get("session_id") or "")
                tool_name = str(kwargs.get("tool_name") or "")
                with self._lock:
                    plan_mode = session_id in self._plan_mode_sessions
                if plan_mode and not _plan_tool_allowed(tool_name, args):
                    self._append_event(session_id, {
                        "event": "plan.guard.blocked",
                        "tool_name": tool_name,
                    })
                    return json.dumps({
                        "ok": False,
                        "error": "PLAN_MUTATION_BLOCKED",
                        "message": "计划模式只允许只读调查和受控计划工具。请先提交计划并等待用户批准后再执行。",
                        "tool": tool_name,
                    }, ensure_ascii=False)
                if callable(next_call):
                    return next_call(args)
                return args

            guard._frakio_plan_guard = True
            execution_callbacks.insert(0, guard)
        except Exception as exc:
            print(f"[hermes_bridge] rich tool middleware unavailable: {exc}", file=sys.stderr, flush=True)

    def _tool_semantic_fields(self, session_id: str, tool_call_id: Any, consume: bool = False) -> dict[str, str]:
        key = (session_id, str(tool_call_id or ""))
        with self._lock:
            semantics = getattr(self, "_tool_semantics", None)
            if not isinstance(semantics, dict):
                return {}
            metadata = semantics.pop(key, {}) if consume else semantics.get(key, {})
        return dict(metadata or {})

    def _configure_rich_tool_descriptions(self, session: AgentSession, enabled: bool) -> None:
        original = session.config.get("original_tools")
        if not isinstance(original, list):
            original = copy.deepcopy(getattr(session.agent, "tools", None) or [])
            session.config["original_tools"] = original
        api_mode = str(session.config.get("api_mode") or "").lower()
        supported = "acp" not in api_mode
        session.config["rich_tool_descriptions"] = bool(enabled and supported)
        session.agent.tools = enrich_tool_definitions(original, bool(enabled and supported))

    def get_or_create(
        self,
        session_id: str,
        profile: str | None = None,
        model: str | None = None,
        provider: str | None = None,
        runtime_revision: str | None = None,
    ) -> AgentSession:
        requested_model = str(model or "").strip()
        requested_provider = str(provider or "").strip()
        requested_revision = str(runtime_revision or "").strip()
        with self._lock:
            existing = self._sessions.get(session_id)
            if existing is not None:
                # If profile changed, destroy old session and recreate
                profile_changed = bool(profile and existing.config.get("profile") != profile)
                revision_changed = bool(
                    requested_revision
                    and str(existing.config.get("runtime_revision") or "") != requested_revision
                )
                runtime_changed = bool(
                    (requested_model and existing.config.get("model") != requested_model)
                    or (requested_provider and existing.config.get("requested_provider") != requested_provider)
                )
                config_changed = profile_changed or runtime_changed or revision_changed
                if config_changed:
                    if (profile_changed or revision_changed) and not existing.running:
                        self._destroy_session(session_id)
                    elif profile_changed or revision_changed:
                        existing.last_used_at = time.time()
                        return existing
                    elif not existing.running:
                        try:
                            self._switch_loaded_session_model(
                                existing,
                                requested_model or str(existing.config.get("model") or ""),
                                requested_provider or str(existing.config.get("provider") or ""),
                                profile or str(existing.config.get("profile") or "default"),
                                add_note=False,
                            )
                            existing.last_used_at = time.time()
                            return existing
                        except Exception as exc:
                            print(
                                "[hermes_bridge] session model hot switch failed; recreating "
                                f"session={session_id} error={exc}",
                                file=sys.stderr,
                                flush=True,
                            )
                            self._destroy_session(session_id)
                    else:
                        self._set_pending_session_model_switch(
                            existing,
                            requested_model or str(existing.config.get("model") or ""),
                            requested_provider or str(existing.config.get("provider") or ""),
                            profile or str(existing.config.get("profile") or "default"),
                        )
                        existing.last_used_at = time.time()
                        return existing
                else:
                    existing.last_used_at = time.time()
                    return existing

            _ensure_agent_imports()
            _suppress_bridge_platform_hint()
            from run_agent import AIAgent

            with _profile_env(profile):
                _refresh_worker_profile_env()
                _refresh_approval_allowlist()
                discovered_mcp_tools = _discover_bridge_mcp_tools()
                cfg = _load_cfg()
                resolved_model = requested_model or _resolve_model(cfg)
                runtime = _resolve_runtime(resolved_model, requested_provider or None)
                agent_cfg = cfg.get("agent") or {}
                prompt = str(agent_cfg.get("system_prompt", "") or "").strip() or None

                agent = AIAgent(
                    model=resolved_model,
                    max_iterations=_cfg_max_turns(cfg, 90),
                    provider=runtime.get("provider"),
                    base_url=runtime.get("base_url"),
                    api_key=runtime.get("api_key"),
                    api_mode=runtime.get("api_mode"),
                    acp_command=runtime.get("command"),
                    acp_args=runtime.get("args"),
                    credential_pool=runtime.get("credential_pool"),
                    quiet_mode=True,
                    verbose_logging=False,
                    reasoning_config=_load_reasoning_config(),
                    service_tier=_load_service_tier(),
                    enabled_toolsets=_load_enabled_toolsets(),
                    # Frakio owns the network/browser surface for this bridge.
                    # Keep Hermes' legacy tools installed for compatibility, but
                    # never expose them beside the Frakio MCP tools.
                    disabled_toolsets=_FRAKIO_DISABLED_HERMES_TOOLSETS,
                    platform=_bridge_platform(),
                    session_id=session_id,
                    session_db=self._db.get_for_profile(profile),
                    ephemeral_system_prompt=prompt,
                    status_callback=self._status_callback(session_id),
                    thinking_callback=self._make_thinking_callback(session_id),
                    reasoning_callback=self._text_event_callback(session_id, "reasoning.delta"),
                    stream_delta_callback=self._stream_delta_callback(session_id),
                    tool_progress_callback=self._tool_progress_callback(session_id),
                    tool_start_callback=self._tool_start_callback(session_id),
                    tool_complete_callback=self._tool_complete_callback(session_id),
                    clarify_callback=self._clarify_callback(session_id),
                )
                agent.compression_enabled = False
                self._install_compression_hook(agent, session_id)
                mcp_tool_names = self._mcp_tool_names(self._agent_tool_names(getattr(agent, "tools", None) or []))

                session = AgentSession(
                    session_id=session_id,
                    agent=agent,
                    history=[],
                    config={
                        "requested_session_id": session_id,
                        "profile": profile or "default",
                        "model": resolved_model,
                        "requested_provider": requested_provider,
                        "provider": runtime.get("provider"),
                        "base_url": runtime.get("base_url"),
                        "api_mode": runtime.get("api_mode"),
                        "runtime_revision": requested_revision,
                        "platform": _bridge_platform(),
                        "resumed": False,
                        "resumed_message_count": 0,
                        "mcp_tool_count": len(discovered_mcp_tools),
                        "active_mcp_tool_count": len(mcp_tool_names),
                        "db_error": self._db.error,
                    },
                )
                session.config["original_tools"] = copy.deepcopy(getattr(agent, "tools", None) or [])
                self._sessions[session_id] = session
                return session

    def _model_switch_note(self, old_model: str, new_model: str, provider: str) -> str:
        provider_label = provider or "configured provider"
        return (
            f"[Note: model was just switched from {old_model or 'unknown'} to {new_model} "
            f"via {provider_label}. Adjust your self-identification accordingly.]"
        )

    def _set_pending_session_model_switch(
        self,
        session: AgentSession,
        model: str,
        provider: str,
        profile: str | None,
    ) -> None:
        requested_model = str(model or "").strip()
        requested_provider = str(provider or "").strip()
        if not requested_model:
            return
        old_model = str(session.config.get("model") or getattr(session.agent, "model", "") or "")
        session.config["pending_model_switch"] = {
            "model": requested_model,
            "provider": requested_provider,
            "profile": profile or session.config.get("profile") or "default",
        }
        session.config["pending_model_switch_note"] = self._model_switch_note(
            old_model,
            requested_model,
            requested_provider or str(session.config.get("provider") or ""),
        )

    def _switch_loaded_session_model(
        self,
        session: AgentSession,
        model: str,
        provider: str,
        profile: str | None,
        *,
        add_note: bool,
    ) -> dict[str, Any]:
        requested_model = str(model or "").strip()
        requested_provider = str(provider or "").strip()
        if not requested_model:
            raise ValueError("model is required")

        target_profile = str(profile or session.config.get("profile") or "default")
        old_model = str(session.config.get("model") or getattr(session.agent, "model", "") or "")

        with _profile_env(target_profile):
            _refresh_worker_profile_env()
            runtime = _resolve_runtime(requested_model, requested_provider or None)

        resolved_provider = str(runtime.get("provider") or requested_provider or "")
        switch_model = getattr(session.agent, "switch_model", None)
        if not callable(switch_model):
            raise RuntimeError("loaded agent does not support switch_model")

        switch_model(
            new_model=requested_model,
            new_provider=resolved_provider,
            api_key=runtime.get("api_key") or "",
            base_url=runtime.get("base_url") or "",
            api_mode=runtime.get("api_mode") or "",
        )
        if resolved_provider.lower() == "moa":
            self._install_moa_reference_callback(session)
        session.config.update({
            "profile": target_profile,
            "model": requested_model,
            "requested_provider": requested_provider,
            "provider": resolved_provider,
            "base_url": runtime.get("base_url"),
            "api_mode": runtime.get("api_mode"),
        })
        session.config.pop("pending_model_switch", None)
        if add_note:
            session.config["pending_model_switch_note"] = self._model_switch_note(
                old_model,
                requested_model,
                resolved_provider,
            )
        session.last_used_at = time.time()
        print(
            "[hermes_bridge] session model switched "
            f"session={session.session_id} model={requested_model} provider={resolved_provider}",
            file=sys.stderr,
            flush=True,
        )
        return {
            "session_id": session.session_id,
            "model": requested_model,
            "provider": resolved_provider,
            "loaded": True,
            "switched": True,
        }

    def _install_moa_reference_callback(self, session: AgentSession) -> None:
        try:
            from agent.moa_loop import MoAClient

            progress_callback = self._tool_progress_callback(session.session_id)

            def reference_callback(event: str, **kwargs: Any) -> None:
                if event == "moa.reference":
                    progress_callback(
                        "moa.reference",
                        str(kwargs.get("label") or ""),
                        str(kwargs.get("text") or ""),
                        None,
                        moa_index=kwargs.get("index"),
                        moa_count=kwargs.get("count"),
                    )
                elif event == "moa.aggregating":
                    progress_callback(
                        "moa.aggregating",
                        str(kwargs.get("aggregator") or ""),
                        None,
                        None,
                        moa_ref_count=kwargs.get("ref_count"),
                    )

            session.agent.client = MoAClient(
                str(getattr(session.agent, "model", "") or session.config.get("model") or "default"),
                reference_callback=reference_callback,
            )
            session.agent._client_kwargs = {}
            session.agent.api_key = getattr(session.agent, "api_key", None) or "moa-virtual-provider"
            session.agent.base_url = "moa://local"
        except Exception as exc:
            print(
                f"[hermes_bridge] failed to install MoA reference callback session={session.session_id} error={exc}",
                file=sys.stderr,
                flush=True,
            )

    def _apply_pending_session_model_switch(self, session: AgentSession) -> None:
        pending = session.config.get("pending_model_switch")
        if not isinstance(pending, dict) or session.running:
            return
        try:
            self._switch_loaded_session_model(
                session,
                str(pending.get("model") or ""),
                str(pending.get("provider") or ""),
                str(pending.get("profile") or session.config.get("profile") or "default"),
                add_note=False,
            )
        except Exception as exc:
            print(
                "[hermes_bridge] pending session model switch failed "
                f"session={session.session_id} error={exc}",
                file=sys.stderr,
                flush=True,
            )

    def _prepend_pending_model_switch_note(self, session: AgentSession, message: Any) -> Any:
        note = str(session.config.pop("pending_model_switch_note", "") or "").strip()
        if not note:
            return message
        if isinstance(message, str):
            return f"{note}\n\n{message}"
        if isinstance(message, list):
            return [{"type": "text", "text": note}, *message]
        return message

    def switch_session_model(
        self,
        session_id: str,
        model: str,
        provider: str | None = None,
        profile: str | None = None,
    ) -> dict[str, Any]:
        requested_model = str(model or "").strip()
        requested_provider = str(provider or "").strip()
        if not requested_model:
            raise ValueError("model is required")
        with self._lock:
            session = self._sessions.get(session_id)
        if session is None:
            return {
                "session_id": session_id,
                "model": requested_model,
                "provider": requested_provider,
                "loaded": False,
                "switched": False,
                "reason": "session_not_loaded",
            }
        with session.lock:
            if session.running:
                self._set_pending_session_model_switch(
                    session,
                    requested_model,
                    requested_provider,
                    profile or str(session.config.get("profile") or "default"),
                )
                return {
                    "session_id": session_id,
                    "model": requested_model,
                    "provider": requested_provider,
                    "loaded": True,
                    "switched": False,
                    "deferred": True,
                    "reason": "session_running",
                }
            return self._switch_loaded_session_model(
                session,
                requested_model,
                requested_provider,
                profile or str(session.config.get("profile") or "default"),
                add_note=True,
            )

    def _install_compression_hook(self, agent: Any, session_id: str) -> None:
        original = getattr(agent, "_compress_context", None)
        if not callable(original):
            return

        def wrapped_compress_context(messages, system_message, **kwargs):
            before_count = len(messages) if isinstance(messages, list) else 0
            approx_tokens = kwargs.get("approx_tokens")
            if not isinstance(approx_tokens, int) or approx_tokens <= 0:
                approx_tokens = self._estimate_context_tokens(agent, messages, system_message)
            print(
                "[hermes_bridge] compression requested "
                f"session={session_id} messages={before_count} "
                f"tokens={approx_tokens if approx_tokens is not None else 'unknown'} "
                f"focus={kwargs.get('focus_topic') or ''}",
                file=sys.stderr,
                flush=True,
            )
            request_id = uuid.uuid4().hex
            response_queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
            with self._lock:
                self._compression_requests[request_id] = response_queue
            self._append_event(session_id, {
                "event": "bridge.compression.requested",
                "request_id": request_id,
                "message_count": before_count,
                "approx_tokens": approx_tokens,
                "focus_topic": kwargs.get("focus_topic"),
                "messages": _jsonable(messages),
            })
            try:
                response = response_queue.get(timeout=180)
                if response.get("error"):
                    raise RuntimeError(str(response.get("error")))
                compressed_messages = response.get("messages")
                if not isinstance(compressed_messages, list):
                    raise RuntimeError("bridge compression response missing messages")
                next_system_message = response.get("system_message", system_message)
                result_approx_tokens = self._estimate_context_tokens(agent, compressed_messages, next_system_message)
                self._append_event(session_id, {
                    "event": "bridge.compression.completed",
                    "request_id": request_id,
                    "message_count": before_count,
                    "result_messages": len(compressed_messages),
                    "approx_tokens": approx_tokens,
                    "result_approx_tokens": result_approx_tokens,
                    "compressed": True,
                })
                return compressed_messages, next_system_message
            except queue.Empty:
                self._append_event(session_id, {
                    "event": "bridge.compression.failed",
                    "request_id": request_id,
                    "message_count": before_count,
                    "approx_tokens": approx_tokens,
                    "error": "bridge compression timed out",
                })
                raise RuntimeError("bridge compression timed out")
            except Exception as exc:
                self._append_event(session_id, {
                    "event": "bridge.compression.failed",
                    "request_id": request_id,
                    "message_count": before_count,
                    "approx_tokens": approx_tokens,
                    "error": str(exc),
                })
                raise
            finally:
                with self._lock:
                    self._compression_requests.pop(request_id, None)

        agent._compress_context = wrapped_compress_context

    def _agent_system_prompt(self, agent: Any, system_message: Any = None) -> str:
        prompt = str(getattr(agent, "_cached_system_prompt", "") or "")
        if prompt:
            return prompt
        try:
            build_prompt = getattr(agent, "_build_system_prompt", None)
            if callable(build_prompt):
                return str(build_prompt(system_message) or "")
        except Exception:
            return str(system_message or "")
        return str(system_message or "")

    def _agent_tool_names(self, tools: Any) -> list[str]:
        return _tool_names_from_definitions(tools)

    def _mcp_tool_names(self, tool_names: Any) -> list[str]:
        return _mcp_tool_names_from_names(tool_names)

    def _estimate_context_info(self, agent: Any, messages: Any, system_message: Any = None) -> dict[str, Any]:
        try:
            from agent.model_metadata import estimate_request_tokens_rough
        except Exception:
            return {}

        prompt = self._agent_system_prompt(agent, system_message)
        tools = getattr(agent, "tools", None) or []
        message_list = messages if isinstance(messages, list) else []
        try:
            tool_names = self._agent_tool_names(tools)
            token_count = estimate_request_tokens_rough(message_list, system_prompt=prompt, tools=tools or None)
            fixed_context_tokens = estimate_request_tokens_rough([], system_prompt=prompt, tools=tools or None)
            system_prompt_tokens = estimate_request_tokens_rough([], system_prompt=prompt, tools=None)
            tool_tokens = max(0, int(fixed_context_tokens or 0) - int(system_prompt_tokens or 0))
            return {
                "token_count": int(token_count) if isinstance(token_count, (int, float)) and token_count > 0 else None,
                "fixed_context_tokens": int(fixed_context_tokens) if isinstance(fixed_context_tokens, (int, float)) and fixed_context_tokens >= 0 else None,
                "system_prompt_tokens": int(system_prompt_tokens) if isinstance(system_prompt_tokens, (int, float)) and system_prompt_tokens >= 0 else None,
                "tool_tokens": tool_tokens,
                "message_count": len(message_list),
                "tool_count": len(tools) if isinstance(tools, list) else 0,
                "tool_names": tool_names,
                "mcp_tool_count": len(self._mcp_tool_names(tool_names)),
                "mcp_tool_names": self._mcp_tool_names(tool_names),
                "system_prompt_chars": len(prompt),
            }
        except Exception:
            return {}

    def _estimate_context_tokens(self, agent: Any, messages: Any, system_message: Any = None) -> int | None:
        token_count = self._estimate_context_info(agent, messages, system_message).get("token_count")
        return int(token_count) if isinstance(token_count, (int, float)) and token_count > 0 else None

    def _bridge_context_ready_event(self, session: AgentSession, instructions: str | None, profile: str | None) -> dict[str, Any]:
        info = self._estimate_context_info(session.agent, [], instructions)
        event = {
            "event": "bridge.context.ready",
            "session_id": session.session_id,
            "profile": profile or session.config.get("profile") or "default",
            "model": session.config.get("model"),
            "provider": session.config.get("provider"),
            **info,
        }
        session.config["context_info"] = event
        return event

    def estimate_context(
        self,
        session_id: str,
        messages: list[dict[str, Any]] | None = None,
        instructions: str | None = None,
        profile: str | None = None,
        model: str | None = None,
        provider: str | None = None,
        runtime_revision: str | None = None,
        workspace: str | None = None,
    ) -> dict[str, Any]:
        session = self.get_or_create(session_id, profile=profile, model=model, provider=provider, runtime_revision=runtime_revision)
        session_cwd_bound = _bind_session_workspace_cwd(session.session_id, workspace)
        try:
            context_info = self._estimate_context_info(session.agent, messages or [], instructions)
        finally:
            if session_cwd_bound:
                _clear_session_workspace_cwd()
        print(
            "[hermes_bridge] context estimate "
            f"session={session_id} profile={profile or 'default'} "
            f"messages={len(messages or [])} system_prompt_chars={context_info.get('system_prompt_chars') or 0} "
            f"tools={context_info.get('tool_count') or 0} "
            f"fixed_tokens={context_info.get('fixed_context_tokens') if context_info.get('fixed_context_tokens') is not None else 'unknown'} "
            f"tokens={context_info.get('token_count') if context_info.get('token_count') is not None else 'unknown'}",
            file=sys.stderr,
            flush=True,
        )
        return {
            "session_id": session_id,
            "profile": profile or session.config.get("profile") or "default",
            "model": session.config.get("model"),
            "provider": session.config.get("provider"),
            **context_info,
        }

    def respond_compression(
        self,
        request_id: str,
        messages: list[dict[str, Any]] | None = None,
        system_message: str | None = None,
        error: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            response_queue = self._compression_requests.get(request_id)
        if response_queue is None:
            raise RuntimeError(f"compression request {request_id} not found")
        response_queue.put({
            "messages": messages,
            "system_message": system_message,
            "error": error,
        })
        return {"request_id": request_id, "handled": True}

    def _destroy_session(self, session_id: str) -> None:
        session = self._sessions.pop(session_id, None)
        if session is None:
            return
        with self._lock:
            for rid in list(self._runs):
                if self._runs[rid].session_id == session_id:
                    del self._runs[rid]

    def _append_event(self, session_id: str, event: dict[str, Any]) -> None:
        with self._lock:
            session = self._sessions.get(session_id)
            run_id = session.current_run_id if session else None
            if run_id and run_id in self._runs:
                self._runs[run_id].events.append(_jsonable(event))

    def _status_callback(self, session_id: str):
        def callback(kind, text=None):
            self._append_event(session_id, {"event": "status", "kind": str(kind), "text": None if text is None else str(text)})

        return callback

    def _text_event_callback(self, session_id: str, event_name: str):
        def callback(text):
            self._append_event(session_id, {"event": event_name, "text": str(text)})

        return callback

    def _make_thinking_callback(self, session_id: str):
        """Create a thinking callback that never forwards spinner text as content.

        The hermes-agent CLI uses thinking_callback for its KawaiiSpinner TUI
        widget — sending decorative text like "(◕‿◕✿) pondering..." during
        API calls.  This is pure CLI UX decoration; it has no place in Web UI
        conversation history.

        Prior behaviour forwarded this text as thinking.delta events, which the
        frontend stored in the message reasoning field.  Over long conversations
        this contaminated the model's context: the LLM learned to reproduce
        kaomoji patterns, creating a self-reinforcing degradation loop.

        This callback sends empty text unconditionally.  The model's real
        reasoning content arrives through reasoning_callback → reasoning.delta,
        which is unaffected.
        """
        def callback(text=None):
            self._append_event(session_id, {"event": "thinking.delta", "text": ""})

        return callback

    def _tool_start_callback(self, session_id: str):
        def callback(tool_call_id, function_name, function_args):
            progress = self._consume_tool_progress(session_id, "tool.started", function_name)
            semantics = self._tool_semantic_fields(session_id, tool_call_id)
            self._append_event(session_id, {
                "event": "tool.started",
                "tool_call_id": str(tool_call_id) if tool_call_id else "",
                "tool_name": str(function_name) if function_name else "",
                "args": _jsonable(function_args) if function_args else {},
                "args_preview": progress.get("preview") or None,
                **semantics,
                "timestamp": progress.get("timestamp") or time.time(),
            })

        return callback

    def _tool_complete_callback(self, session_id: str):
        def callback(tool_call_id, function_name, function_args, function_result=None):
            progress = self._consume_tool_progress(session_id, "tool.completed", function_name)
            semantics = self._tool_semantic_fields(session_id, tool_call_id, consume=True)
            result_text = "" if function_result is None else str(function_result)
            print(
                "[hermes_bridge] tool_complete_callback "
                f"session={session_id} tool={function_name} "
                f"tool_call_id={tool_call_id} result_none={function_result is None} "
                f"result_len={len(result_text)}",
                file=sys.stderr,
                flush=True,
            )
            self._append_event(session_id, {
                "event": "tool.completed",
                "tool_call_id": str(tool_call_id) if tool_call_id else "",
                "tool_name": str(function_name) if function_name else "",
                "args": _jsonable(function_args) if function_args else {},
                "result": _jsonable(function_result) if function_result is not None else None,
                "result_preview": progress.get("preview") or (str(function_result)[:500] if function_result else None),
                "duration": progress.get("duration") or 0,
                "is_error": bool(progress.get("is_error") or progress.get("error")),
                "error": progress.get("error") or None,
                **semantics,
                "timestamp": progress.get("timestamp") or time.time(),
            })

        return callback

    def _consume_tool_progress(self, session_id: str, event_type: str, function_name=None) -> dict[str, Any]:
        key = (session_id, event_type, str(function_name or ""))
        with self._lock:
            queued = self._tool_progress_events.get(key) or []
            if not queued:
                return {}
            event = queued.pop(0)
            if queued:
                self._tool_progress_events[key] = queued
            else:
                self._tool_progress_events.pop(key, None)
            return event

    def _remember_tool_progress(self, session_id: str, event_type: str, function_name=None, preview=None, function_args=None, **kwargs) -> None:
        key = (session_id, event_type, str(function_name or ""))
        event = {
            "preview": str(preview)[:4096] if preview is not None else "",
            "args": _jsonable(function_args) if function_args else {},
            "duration": kwargs.get("duration") or kwargs.get("duration_seconds") or 0,
            "is_error": kwargs.get("is_error") or kwargs.get("failed") or False,
            "error": str(kwargs.get("error") or "")[:1000],
            "timestamp": kwargs.get("timestamp") or time.time(),
        }
        with self._lock:
            self._tool_progress_events.setdefault(key, []).append(event)
            if len(self._tool_progress_events[key]) > 20:
                self._tool_progress_events[key] = self._tool_progress_events[key][-20:]

    def _tool_progress_callback(self, session_id: str):
        def callback(event_type, function_name=None, preview=None, function_args=None, **kwargs):
            if event_type in (None, "tool.started", "tool.completed") or str(event_type or "").startswith("subagent."):
                print(
                    "[hermes_bridge] tool_progress_callback "
                    f"session={session_id} event={event_type} tool={function_name} "
                    f"kwargs_keys={sorted(kwargs.keys())} "
                    f"preview_len={len(str(preview)) if preview is not None else 0}",
                    file=sys.stderr,
                    flush=True,
                )
            if event_type == "reasoning.available":
                self._append_event(session_id, {
                    "event": "reasoning.available",
                    "text": str(preview) if preview else "",
                })
                return

            if str(event_type or "").startswith("subagent."):
                payload = {
                    "event": str(event_type),
                    "tool_name": str(function_name) if function_name else "",
                    "text": str(preview) if preview is not None else "",
                    "args": _jsonable(function_args) if function_args else {},
                }
                for key, value in kwargs.items():
                    payload[str(key)] = _jsonable(value)
                self._append_event(session_id, payload)
                return

            if event_type == "moa.reference":
                payload = {
                    "event": "moa.reference",
                    "label": str(function_name or kwargs.get("label") or "reference"),
                    "text": str(preview) if preview is not None else "",
                }
                if kwargs.get("moa_index") is not None:
                    payload["index"] = _jsonable(kwargs.get("moa_index"))
                if kwargs.get("moa_count") is not None:
                    payload["count"] = _jsonable(kwargs.get("moa_count"))
                self._append_event(session_id, payload)
                return

            if event_type == "moa.aggregating":
                self._append_event(session_id, {
                    "event": "moa.aggregating",
                    "aggregator": str(function_name or kwargs.get("aggregator") or ""),
                })
                return

            if event_type == "_thinking":
                text = function_name
                if text:
                    self._append_event(session_id, {
                        "event": "reasoning.delta",
                        "text": str(text),
                    })
                return

            if event_type in (None, "tool.started"):
                # AIAgent also calls tool_start_callback with the real tool_call_id.
                # Use that event as canonical so resume/replay can match results.
                if event_type == "tool.started":
                    self._remember_tool_progress(session_id, event_type, function_name, preview, function_args, **kwargs)
                return

            if event_type == "tool.completed":
                # AIAgent sends the full function_result to tool_complete_callback.
                self._remember_tool_progress(session_id, event_type, function_name, preview, function_args, **kwargs)
                return

        return callback

    def _step_callback(self, session_id: str):
        def callback(step_info=None):
            self._append_event(session_id, {
                "event": "step",
                "step_info": _jsonable(step_info) if step_info else None,
            })

        return callback

    def _stream_delta_callback(self, session_id: str):
        def callback(delta=None):
            if delta is None:
                # Turn boundary signal (tools about to execute)
                self._append_event(session_id, {
                    "event": "turn.boundary",
                })
                return
            # Text deltas are already captured by the per-run stream_callback
            # passed to run_conversation.  Only consume boundary signals here
            # so registering this callback does not duplicate assistant text.

        return callback

    def _approval_callback(self, session_id: str):
        def callback(
            command: str,
            description: str,
            *,
            allow_permanent: bool = True,
            smart_denied: bool = False,
        ) -> str:
            with self._lock:
                sessions = getattr(self, "_sessions", {})
                session = sessions.get(session_id)
                approval_mode = str(session.config.get("run_approval_mode") if session else "smart")
            if approval_mode == "off":
                return "once"
            approval_id = uuid.uuid4().hex
            response_queue: queue.Queue[str] = queue.Queue(maxsize=1)
            choices = (
                ["once", "deny"]
                if smart_denied
                else (["once", "session", "always", "deny"] if allow_permanent else ["once", "session", "deny"])
            )
            with self._lock:
                self._approval_requests[approval_id] = response_queue
                self._approval_allowed_choices[approval_id] = set(choices)
            self._append_event(session_id, {
                "event": "approval.requested",
                "approval_id": approval_id,
                "command": str(command or ""),
                "description": str(description or ""),
                "choices": choices,
                "allow_permanent": bool(allow_permanent and not smart_denied),
                "smart_denied": bool(smart_denied),
                "timeout_ms": APPROVAL_TIMEOUT_MS,
            })
            try:
                choice = response_queue.get(timeout=APPROVAL_TIMEOUT_SECONDS)
            except queue.Empty:
                choice = "deny"
            finally:
                with self._lock:
                    self._approval_requests.pop(approval_id, None)
                    self._approval_allowed_choices.pop(approval_id, None)
            self._append_event(session_id, {
                "event": "approval.resolved",
                "approval_id": approval_id,
                "choice": choice,
            })
            return choice

        return callback

    def _clarify_callback(self, session_id: str):
        def callback(question: str, choices: list[str] | None = None) -> str:
            clarify_id = uuid.uuid4().hex
            response_queue: queue.Queue[str] = queue.Queue(maxsize=1)
            with self._lock:
                self._clarify_requests[clarify_id] = response_queue
            self._append_event(session_id, {
                "event": "clarify.requested",
                "clarify_id": clarify_id,
                "question": str(question or ""),
                "choices": list(choices) if choices else None,
                "timeout_ms": 300_000,
            })
            try:
                user_response = response_queue.get(timeout=300)
            except queue.Empty:
                user_response = "[user did not respond within 5m]"
            finally:
                with self._lock:
                    self._clarify_requests.pop(clarify_id, None)
            return user_response

        return callback

    def _approval_dispatcher(self, command: str, description: str, *, allow_permanent: bool = True) -> str:
        session_id = str(getattr(self._run_context, "session_id", "") or "")
        if not session_id:
            return "deny"
        with self._lock:
            handler = self._approval_handlers.get(session_id)
        if handler is None:
            return "deny"
        return handler(command, description, allow_permanent=allow_permanent)

    def _install_approval_dispatcher_for_current_thread(self, session_id: str) -> None:
        from tools.terminal_tool import set_approval_callback

        # terminal_tool stores callbacks in threading.local(), and Hermes
        # propagates that callback object into tool worker threads. Bind the
        # session id into the callback itself instead of relying on this
        # bridge's thread-local run context, which is not propagated by Hermes.
        set_approval_callback(self._approval_callback(session_id))

    def _enter_exec_ask_scope(self) -> None:
        with self._lock:
            if self._exec_ask_depth == 0:
                self._exec_ask_previous = os.environ.get("HERMES_EXEC_ASK")
                os.environ["HERMES_EXEC_ASK"] = "1"
            self._exec_ask_depth += 1

    def _exit_exec_ask_scope(self) -> None:
        with self._lock:
            if self._exec_ask_depth <= 0:
                return
            self._exec_ask_depth -= 1
            if self._exec_ask_depth > 0:
                return
            previous = self._exec_ask_previous
            self._exec_ask_previous = None
            if previous is None:
                os.environ.pop("HERMES_EXEC_ASK", None)
            else:
                os.environ["HERMES_EXEC_ASK"] = previous

    def _gateway_approval_notify(self, session_id: str):
        def callback(approval_data: dict[str, Any]) -> None:
            with self._lock:
                sessions = getattr(self, "_sessions", {})
                session = sessions.get(session_id)
                approval_mode = str(session.config.get("run_approval_mode") if session else "smart")
            if approval_mode == "off":
                try:
                    from tools.approval import resolve_gateway_approval
                    resolve_gateway_approval(session_id, "once")
                except Exception:
                    pass
                return
            approval_id = uuid.uuid4().hex
            smart_denied = bool(approval_data.get("smart_denied"))
            allow_permanent = bool(approval_data.get("allow_permanent", not smart_denied)) and not smart_denied
            requested_choices = [
                str(choice).strip().lower()
                for choice in (approval_data.get("choices") or [])
                if str(choice).strip().lower() in {"once", "session", "always", "deny"}
            ]
            choices = (
                ["once", "deny"]
                if smart_denied
                else (requested_choices or (["once", "session", "always", "deny"] if allow_permanent else ["once", "session", "deny"]))
            )
            if not allow_permanent:
                choices = [choice for choice in choices if choice != "always"]
            if "deny" not in choices:
                choices.append("deny")
            pattern_keys = _approval_pattern_keys(approval_data)
            with self._lock:
                self._gateway_approval_requests[approval_id] = session_id
                self._gateway_approval_pattern_keys[approval_id] = pattern_keys
                self._approval_allowed_choices[approval_id] = set(choices)
            self._append_event(session_id, {
                "event": "approval.requested",
                "approval_id": approval_id,
                "command": str(approval_data.get("command") or ""),
                "description": str(approval_data.get("description") or ""),
                "pattern_keys": pattern_keys,
                "choices": choices,
                "allow_permanent": allow_permanent,
                "smart_denied": smart_denied,
                "timeout_ms": 300_000,
            })

        return callback

    def _prepersist_user_message(
        self,
        session: AgentSession,
        message: Any,
        storage_message: Any | None,
        conversation_history: list[dict[str, Any]] | None,
        profile: str | None,
        source: str | None = None,
    ) -> bool:
        persist_message = storage_message if storage_message is not None else message
        user_content = str(persist_message) if not isinstance(persist_message, dict) else str(persist_message.get("content", persist_message))
        if not user_content.strip():
            return False

        db = self._db.get_for_profile(profile)
        if db is None:
            return False

        history_len = len(conversation_history) if conversation_history else 0

        try:
            if hasattr(db, "create_session"):
                db.create_session(
                    session_id=session.session_id,
                    source=source or _bridge_platform(),
                    model=session.config.get("model"),
                )

            if hasattr(db, "get_messages"):
                messages = db.get_messages(session.session_id)
                if messages:
                    last = messages[-1]
                    if last.get("role") == "user" and last.get("content") == user_content:
                        self._align_prepersist_flush_cursor(session, history_len)
                        return False

            db.append_message(
                session_id=session.session_id,
                role="user",
                content=user_content,
            )

            # AIAgent will build messages as conversation_history + current user.
            # Since the current user was pre-persisted above, align the flush
            # cursor so the normal end-of-turn flush starts at assistant/tool
            # messages generated by this run.
            self._align_prepersist_flush_cursor(session, history_len)
            return True
        except Exception:
            return False

    def _align_prepersist_flush_cursor(self, session: AgentSession, history_len: int) -> None:
        try:
            session.agent._last_flushed_db_idx = history_len + 1
        except Exception:
            pass

    @staticmethod
    def _attachment_manifest(attachments: list[dict[str, Any]]) -> str:
        lines: list[str] = []
        for attachment in attachments:
            if str(attachment.get("kind") or "") == "image":
                continue
            name = str(attachment.get("name") or "attachment")
            kind = str(attachment.get("kind") or "file")
            mime_type = str(attachment.get("mime_type") or "application/octet-stream")
            file_path = str(attachment.get("path") or "")
            lines.append(
                f"[Attached {kind}: {name} ({mime_type}) at {file_path}. "
                "Inspect this local file with the appropriate read_file, document, transcription, video, archive, or terminal tool.]"
            )
        return "\n\n".join(lines)

    @staticmethod
    def _vision_descriptions(image_paths: list[str], profile: str | None = None) -> str:
        from tools.vision_tools import vision_analyze_tool

        descriptions: list[str] = []
        cfg = _load_cfg(profile)
        vision_cfg = ((cfg.get("auxiliary") or {}).get("vision") or {}) if isinstance(cfg, dict) else {}
        try:
            timeout_seconds = max(15.0, min(float(vision_cfg.get("timeout") or 120), 180.0)) + 5.0
        except (TypeError, ValueError):
            timeout_seconds = 125.0
        prompt = (
            "Describe everything visible in this image in thorough detail. "
            "Include all readable text, code, data, objects, people, layout, and colors."
        )
        for image_path in image_paths:
            try:
                raw = asyncio.run(asyncio.wait_for(
                    vision_analyze_tool(image_url=image_path, user_prompt=prompt),
                    timeout=timeout_seconds,
                ))
                result = json.loads(raw) if isinstance(raw, str) else raw
            except TimeoutError as exc:
                raise RuntimeError(f"附件图片分析超时：{image_path} ({timeout_seconds:.0f}s)") from exc
            except Exception as exc:
                raise RuntimeError(f"附件图片分析失败：{image_path} ({exc})") from exc
            if not isinstance(result, dict) or not result.get("success") or not str(result.get("analysis") or "").strip():
                detail = result.get("error") if isinstance(result, dict) else "empty vision result"
                raise RuntimeError(f"附件图片分析失败：{image_path} ({detail or 'unknown error'})")
            descriptions.append(
                f"[The user attached an image at {image_path}. Vision analysis:\n{result['analysis']}\n"
                f"Use vision_analyze with image_url={image_path!r} if a closer look is needed.]"
            )
        return "\n\n".join(descriptions)

    def _prepare_attachment_message(
        self,
        session: AgentSession,
        message: Any,
        attachments: list[dict[str, Any]] | None,
        profile: str | None,
    ) -> Any:
        items = [item for item in (attachments or []) if isinstance(item, dict)]
        if not items:
            return message
        for item in items:
            file_path = str(item.get("path") or "")
            if not file_path or not os.path.isfile(file_path):
                raise RuntimeError(f"附件文件不存在或不可读：{item.get('name') or file_path or 'unknown'}")

        text = str(message or "").strip() or "请查看并处理这些附件。"
        manifest = self._attachment_manifest(items)
        if manifest:
            text = f"{text}\n\n{manifest}"
        image_paths = [str(item.get("path")) for item in items if str(item.get("kind") or "") == "image"]
        if not image_paths:
            return text

        try:
            from agent.image_routing import build_native_content_parts, decide_image_input_mode

            mode = decide_image_input_mode(
                str(session.config.get("provider") or ""),
                str(session.config.get("model") or ""),
                _load_cfg(profile),
            )
        except Exception as exc:
            raise RuntimeError(f"附件图片路由初始化失败：{exc}") from exc

        if mode == "native":
            parts, skipped = build_native_content_parts(text, image_paths)
            if skipped:
                raise RuntimeError(f"附件图片无法读取或转换：{', '.join(skipped)}")
            if not any(isinstance(part, dict) and part.get("type") == "image_url" for part in parts):
                raise RuntimeError("附件图片没有进入 Hermes 多模态请求。")
            return parts

        descriptions = self._vision_descriptions(image_paths, profile)
        return f"{descriptions}\n\n{text}" if descriptions else text

    def _session_db_message_count(self, session_id: str, profile: str | None) -> int | None:
        db = self._db.get_for_profile(profile)
        if db is None or not hasattr(db, "get_messages"):
            return None
        try:
            return len(db.get_messages(session_id) or [])
        except Exception:
            return None

    def _sync_result_tail_to_session_db(
        self,
        session: AgentSession,
        result: dict[str, Any],
        conversation_history: list[dict[str, Any]] | None,
        profile: str | None,
        db_count_after_prepersist: int | None,
    ) -> None:
        db = self._db.get_for_profile(profile)
        if db is None or db_count_after_prepersist is None:
            return

        after_count = self._session_db_message_count(session.session_id, profile)
        if after_count is None:
            return

        messages = result.get("messages")
        if not isinstance(messages, list):
            return

        history_len = len(conversation_history) if conversation_history else 0
        generated = [
            msg for msg in messages[history_len + 1:]
            if isinstance(msg, dict) and msg.get("role") in {"assistant", "tool"}
        ]
        if not generated:
            return

        already_persisted = max(0, after_count - db_count_after_prepersist)
        if already_persisted >= len(generated):
            return
        generated = generated[already_persisted:]

        appended = 0
        for msg in generated:
            try:
                db.append_message(
                    session_id=session.session_id,
                    role=str(msg.get("role") or "assistant"),
                    content=msg.get("content"),
                    tool_name=msg.get("tool_name"),
                    tool_calls=msg.get("tool_calls") if isinstance(msg.get("tool_calls"), list) else None,
                    tool_call_id=msg.get("tool_call_id"),
                    finish_reason=msg.get("finish_reason"),
                    reasoning=msg.get("reasoning") if msg.get("role") == "assistant" else None,
                    reasoning_content=msg.get("reasoning_content") if msg.get("role") == "assistant" else None,
                    reasoning_details=msg.get("reasoning_details") if msg.get("role") == "assistant" else None,
                    codex_reasoning_items=msg.get("codex_reasoning_items") if msg.get("role") == "assistant" else None,
                    codex_message_items=msg.get("codex_message_items") if msg.get("role") == "assistant" else None,
                )
                appended += 1
            except Exception:
                break

        if appended:
            print(
                "[hermes_bridge] synced missing result tail to session db "
                f"session={session.session_id} appended={appended}",
                file=sys.stderr,
                flush=True,
            )

    def _result_from_agent_messages_for_sync(self, session: AgentSession) -> dict[str, Any] | None:
        for attr in ("messages", "_messages", "_session_messages"):
            messages = getattr(session.agent, attr, None)
            if isinstance(messages, list):
                return {"messages": copy.deepcopy(messages)}
        if isinstance(session.history, list) and session.history:
            return {"messages": copy.deepcopy(session.history)}
        return None

    def start_chat(
        self,
        session_id: str,
        message: Any,
        storage_message: Any | None = None,
        attachments: list[dict[str, Any]] | None = None,
        instructions: str | None = None,
        conversation_history: list[dict[str, Any]] | None = None,
        profile: str | None = None,
        force_compress: bool = False,
        model: str | None = None,
        provider: str | None = None,
        runtime_revision: str | None = None,
        workspace: str | None = None,
        source: str | None = None,
        reasoning_effort: str | None = None,
        speed_mode: str | None = None,
        speed_provider_mode: str | None = None,
        runtime_overrides: dict[str, Any] | None = None,
        ephemeral: bool = False,
        host_run_id: str | None = None,
    ) -> RunRecord:
        session = self.get_or_create(session_id, profile=profile, model=model, provider=provider, runtime_revision=runtime_revision)
        with session.lock:
            if session.running:
                raise RuntimeError(f"session {session_id} is already running")
            run_id = str(host_run_id or '').strip() or uuid.uuid4().hex
            if run_id in self._runs:
                raise RuntimeError(f"run {run_id} already exists")
            record = RunRecord(run_id=run_id, session_id=session_id)
            with self._lock:
                self._runs[run_id] = record
            session.running = True
            session.current_run_id = run_id
            session.last_used_at = time.time()
            session_cwd_bound = _bind_session_workspace_cwd(session.session_id, workspace)
            try:
                context_event = self._bridge_context_ready_event(session, instructions, profile)
                if context_event:
                    record.events.append(_jsonable(context_event))
            finally:
                if session_cwd_bound:
                    _clear_session_workspace_cwd()

        thread = threading.Thread(
            target=self._run_chat,
            args=(session, record, message, storage_message, attachments, instructions, conversation_history, profile, force_compress, workspace, source, reasoning_effort, speed_mode, speed_provider_mode, runtime_overrides, ephemeral),
            daemon=True,
            name=f"hermes-bridge-run-{run_id[:8]}",
        )
        thread.start()
        return record

    def _run_chat(self, session: AgentSession, record: RunRecord, message: Any, storage_message: Any | None = None, attachments: list[dict[str, Any]] | None = None, instructions: str | None = None, conversation_history: list[dict[str, Any]] | None = None, profile: str | None = None, force_compress: bool = False, workspace: str | None = None, source: str | None = None, reasoning_effort: str | None = None, speed_mode: str | None = None, speed_provider_mode: str | None = None, runtime_overrides: dict[str, Any] | None = None, ephemeral: bool = False) -> None:
        with _profile_env(profile):
            _refresh_approval_allowlist()
            _install_execute_code_approval_memory_patch()
            def stream_callback(delta: str) -> None:
                with self._lock:
                    text = str(delta)
                    # Keep `deltas` for the aggregated `output`/resume snapshot,
                    # AND record each text chunk as an ordered event in the SAME
                    # `events` list used by tool.started/tool.completed. Text and
                    # tool events were previously tracked in two parallel lists
                    # with no relative ordering, so when the model interleaved
                    # narration and tool calls ("text → tool → more text") the
                    # consumer reordered them — processing all events before the
                    # aggregated delta — which visibly split a word across the
                    # tool boundary. Recording text as ordered events preserves
                    # the true interleaving.
                    record.deltas.append(text)
                    if text:
                        record.events.append({"event": "stream.delta", "delta": text})

            approval_session_token = None
            registered_gateway_approval_session = None
            exec_ask_scope_entered = False
            session_cwd_bound = False
            db_count_after_prepersist: int | None = None
            result_for_tail_sync: dict[str, Any] | None = None
            tail_synced = False
            previous_memory_nudge_interval: Any = None
            frakio_owns_memory_review = (runtime_overrides or {}).get("frakio_memory_review_owner") is True
            try:
                if frakio_owns_memory_review:
                    previous_memory_nudge_interval = getattr(session.agent, "_memory_nudge_interval", None)
                    # Frakio runs one cross-runtime review after the whole turn.
                    # Disable only this session's Hermes background review; the
                    # foreground memory tool and the user's global profile stay intact.
                    session.agent._memory_nudge_interval = 0
                session.config["run_approval_mode"] = str((runtime_overrides or {}).get("approval_mode") or "smart")
                session_cwd_bound = _bind_session_workspace_cwd(session.session_id, workspace)
                if (runtime_overrides or {}).get("plan_mode") is True:
                    with self._lock:
                        self._plan_mode_sessions.add(session.session_id)
                try:
                    self._enter_exec_ask_scope()
                    exec_ask_scope_entered = True
                    self._install_approval_dispatcher_for_current_thread(session.session_id)
                    with self._lock:
                        self._approval_handlers[session.session_id] = self._approval_callback(session.session_id)
                    self._run_context.session_id = session.session_id
                except Exception:
                    self._run_context.session_id = session.session_id
                try:
                    from tools.approval import register_gateway_notify, set_current_session_key

                    approval_session_token = set_current_session_key(session.session_id)
                    register_gateway_notify(session.session_id, self._gateway_approval_notify(session.session_id))
                    registered_gateway_approval_session = session.session_id
                except Exception:
                    pass
                if not ephemeral:
                    self._prepersist_user_message(session, message, storage_message, conversation_history, profile, source)
                    db_count_after_prepersist = self._session_db_message_count(session.session_id, profile)
                prepared_message = self._prepare_attachment_message(session, message, attachments, profile)
                agent_message = self._prepend_pending_model_switch_note(session, prepared_message)
                rich_tool_descriptions = (
                    (runtime_overrides or {}).get("rich_tool_descriptions", True) is not False
                    and not session.config.get("rich_tool_schema_rejected")
                )
                self._configure_rich_tool_descriptions(session, rich_tool_descriptions)
                if session.config.get("rich_tool_descriptions"):
                    metadata_instruction = (
                        "For every tool call, include the required _displayName and _intent fields. "
                        "They are UI metadata only: use 2-4 words for _displayName and one or two short sentences for _intent, "
                        "following the current conversation language."
                    )
                    instructions = f"{instructions}\n\n{metadata_instruction}" if instructions else metadata_instruction
                if force_compress:
                    compress = getattr(session.agent, "_compress_context", None)
                    if callable(compress):
                        compressed_history, compressed_system = compress(
                            conversation_history if isinstance(conversation_history, list) else [],
                            instructions,
                            approx_tokens=None,
                            focus_topic="debug_force_compress",
                        )
                        if isinstance(compressed_history, list):
                            conversation_history = compressed_history
                        if isinstance(compressed_system, str):
                            instructions = compressed_system
                kwargs: dict[str, Any] = dict(
                    task_id=session.session_id,
                    stream_callback=stream_callback,
                )
                if instructions:
                    kwargs["system_message"] = instructions
                if conversation_history is not None:
                    kwargs["conversation_history"] = conversation_history
                with _temporary_run_overrides(session.agent, reasoning_effort, speed_mode, speed_provider_mode, runtime_overrides):
                    try:
                        result = session.agent.run_conversation(agent_message, **kwargs)
                    except Exception as first_error:
                        tool_started = any(event.get("event") == "tool.started" for event in record.events)
                        if not session.config.get("rich_tool_descriptions") or tool_started or not is_metadata_schema_error(first_error):
                            raise
                        self._configure_rich_tool_descriptions(session, False)
                        session.config["rich_tool_schema_rejected"] = True
                        result = session.agent.run_conversation(agent_message, **kwargs)
                result = _jsonable(result if isinstance(result, dict) else {"value": result})
                result_for_tail_sync = result
                if not ephemeral:
                    self._sync_result_tail_to_session_db(
                        session,
                        result,
                        conversation_history,
                        profile,
                        db_count_after_prepersist,
                    )
                tail_synced = True
                final_response = str(
                    result.get("final_response")
                    or result.get("response")
                    or result.get("output")
                    or "".join(record.deltas)
                    or ""
                ).strip()
                title_db = self._db.get_for_profile(profile)
                if not ephemeral and title_db is not None and final_response and not result.get("failed") and not result.get("partial"):
                    try:
                        from agent.title_generator import maybe_auto_title

                        def title_callback(title: str) -> None:
                            cleaned = str(title or "").strip()
                            if not cleaned:
                                return
                            with self._lock:
                                record.events.append(_jsonable({
                                    "event": "session.title.updated",
                                    "session_id": session.session_id,
                                    "title": cleaned,
                                }))

                        maybe_auto_title(
                            title_db,
                            session.session_id,
                            _title_user_message(message),
                            final_response,
                            result.get("messages", []) if isinstance(result.get("messages"), list) else [],
                            failure_callback=getattr(session.agent, "_emit_auxiliary_failure", None),
                            main_runtime={
                                "model": getattr(session.agent, "model", None),
                                "provider": getattr(session.agent, "provider", None),
                                "base_url": getattr(session.agent, "base_url", None),
                                "api_key": getattr(session.agent, "api_key", None),
                                "api_mode": getattr(session.agent, "api_mode", None),
                            },
                            title_callback=title_callback,
                        )
                    except Exception:
                        pass
                with session.lock:
                    if isinstance(result.get("messages"), list):
                        session.history = result["messages"]
                    record.status = "interrupted" if result.get("interrupted") else "complete"
                    record.result = result
                    record.ended_at = time.time()
                    session.running = False
                    session.current_run_id = None
                    session.last_used_at = time.time()
                self._apply_pending_session_model_switch(session)
            except Exception as exc:
                if not ephemeral and not tail_synced:
                    try:
                        fallback_result = result_for_tail_sync or self._result_from_agent_messages_for_sync(session)
                        if fallback_result is not None:
                            self._sync_result_tail_to_session_db(
                                session,
                                fallback_result,
                                conversation_history,
                                profile,
                                db_count_after_prepersist,
                            )
                    except Exception:
                        pass
                with session.lock:
                    record.status = "error"
                    record.error = str(exc)
                    record.result = {"error": str(exc), "traceback": traceback.format_exc()}
                    record.ended_at = time.time()
                    session.running = False
                    session.current_run_id = None
                    session.last_used_at = time.time()
                self._apply_pending_session_model_switch(session)
            finally:
                if frakio_owns_memory_review:
                    try:
                        session.agent._memory_nudge_interval = previous_memory_nudge_interval
                    except Exception:
                        pass
                with self._lock:
                    self._approval_handlers.pop(session.session_id, None)
                    self._plan_mode_sessions.discard(session.session_id)
                    semantics = getattr(self, "_tool_semantics", {})
                    for key in [key for key in semantics if key[0] == session.session_id]:
                        semantics.pop(key, None)
                try:
                    del self._run_context.session_id
                except AttributeError:
                    pass
                if approval_session_token is not None:
                    try:
                        from tools.approval import reset_current_session_key, unregister_gateway_notify

                        if registered_gateway_approval_session is not None:
                            unregister_gateway_notify(registered_gateway_approval_session)
                        reset_current_session_key(approval_session_token)
                    except Exception:
                        pass
                if exec_ask_scope_entered:
                    self._exit_exec_ask_scope()
                if session_cwd_bound:
                    _clear_session_workspace_cwd()

    def interrupt(self, session_id: str, message: str | None = None) -> dict[str, Any]:
        with self._lock:
            session = self._sessions.get(session_id)
        if session is None:
            raise KeyError(f"unknown session: {session_id}")
        if not hasattr(session.agent, "interrupt"):
            raise RuntimeError("agent does not support interrupt")
        session.agent.interrupt(message)
        deadline = time.time() + 10.0
        synced = False
        while time.time() < deadline:
            with session.lock:
                if not session.running:
                    synced = True
                    break
            time.sleep(0.05)
        return {"status": "interrupted", "session_id": session_id, "synced": synced}

    def steer(self, session_id: str, text: str) -> dict[str, Any]:
        with self._lock:
            session = self._sessions.get(session_id)
        if session is None:
            raise KeyError(f"unknown session: {session_id}")
        if not hasattr(session.agent, "steer"):
            raise RuntimeError("agent does not support steer")
        accepted = bool(session.agent.steer(text))
        return {"status": "queued" if accepted else "rejected", "accepted": accepted, "text": text}

    def respond_approval(self, approval_id: str, choice: str) -> dict[str, Any]:
        cleaned = str(choice or "deny").strip().lower()
        with self._lock:
            response_queue = self._approval_requests.get(approval_id)
            allowed_choices = self._approval_allowed_choices.get(approval_id)
        if cleaned not in {"once", "session", "always", "deny"} or (
            allowed_choices is not None and cleaned not in allowed_choices
        ):
            return {
                "approval_id": approval_id,
                "resolved": False,
                "choice": cleaned,
                "allowed_choices": sorted(allowed_choices or []),
                "error": "approval choice is not allowed for this request",
            }
        if response_queue is None:
            with self._lock:
                gateway_session_id = self._gateway_approval_requests.pop(approval_id, None)
                pattern_keys = self._gateway_approval_pattern_keys.pop(approval_id, [])
                self._approval_allowed_choices.pop(approval_id, None)
            if gateway_session_id is None:
                return {"approval_id": approval_id, "resolved": False, "choice": cleaned}
            try:
                from tools.approval import resolve_gateway_approval

                resolved = resolve_gateway_approval(gateway_session_id, cleaned) > 0
            except Exception:
                resolved = False
            if resolved:
                _persist_execute_code_approval_choice(gateway_session_id, pattern_keys, cleaned)
            self._append_event(gateway_session_id, {
                "event": "approval.resolved",
                "approval_id": approval_id,
                "choice": cleaned,
            })
            return {"approval_id": approval_id, "resolved": resolved, "choice": cleaned}
        try:
            response_queue.put_nowait(cleaned)
        except queue.Full:
            pass
        return {"approval_id": approval_id, "resolved": True, "choice": cleaned}

    def respond_clarify(self, clarify_id: str, response: str) -> dict[str, Any]:
        with self._lock:
            response_queue = self._clarify_requests.get(clarify_id)
        if response_queue is None:
            return {"clarify_id": clarify_id, "resolved": False}
        try:
            response_queue.put_nowait(response)
        except queue.Full:
            pass
        return {"clarify_id": clarify_id, "resolved": True}

    def get_history(self, session_id: str) -> dict[str, Any]:
        with self._lock:
            session = self._sessions.get(session_id)
        if session is None:
            raise KeyError(f"unknown session: {session_id}")
        with session.lock:
            return {"session_id": session_id, "history": copy.deepcopy(session.history)}

    def get_session_title(self, session_id: str, profile: str | None = None) -> dict[str, Any]:
        if not session_id:
            raise ValueError("session_id is required")
        db = self._db.get_for_profile(profile)
        title = None
        if db is not None and hasattr(db, "get_session_title"):
            try:
                title = db.get_session_title(session_id)
            except Exception:
                title = None
        return {"session_id": session_id, "title": str(title or "")}

    def generate_title(
        self,
        transcript: str,
        profile: str | None = None,
        timeout: float = 30.0,
    ) -> dict[str, Any]:
        content = str(transcript or "").strip()
        if not content:
            raise ValueError("transcript is required")
        if len(content) > 6000:
            content = content[-6000:]

        instructions = (
            "为下面的对话生成一个简短、具体的标题。标题必须使用用户主要使用的语言，"
            "中文控制在 3 到 12 个汉字，其他语言控制在 3 到 7 个词。"
            "只返回标题，不要引号、前缀、解释、Markdown 或结尾标点。"
        )
        with _profile_env(profile):
            _refresh_worker_profile_env()
            from agent.oneshot import run_oneshot

            title = run_oneshot(
                instructions=instructions,
                user_input=content,
                task="title_generation",
                max_tokens=120,
                temperature=0.3,
                timeout=max(1.0, min(float(timeout or 30.0), 60.0)),
            )
        return {"title": str(title or "").strip()}

    def review_memory(
        self,
        instructions: str,
        user_input: str,
        profile: str | None = None,
        timeout: float = 60.0,
        main_runtime: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not str(user_input or "").strip():
            raise ValueError("memory review input is required")
        with _profile_env(profile):
            _refresh_worker_profile_env()
            from agent.auxiliary_client import call_llm, extract_content_or_reasoning

            runtime = dict(main_runtime or {})
            extra_body = runtime.pop("request_overrides", {})
            response = call_llm(
                task="memory_review",
                provider=runtime.get("provider"),
                model=runtime.get("model"),
                base_url=runtime.get("base_url"),
                api_key=runtime.get("api_key"),
                api_mode=runtime.get("api_mode"),
                messages=[
                    {"role": "system", "content": str(instructions or "")},
                    {"role": "user", "content": str(user_input or "")[-16000:]},
                ],
                max_tokens=1200,
                temperature=0.1,
                timeout=max(5.0, min(float(timeout or 60.0), 300.0)),
                extra_body=extra_body if isinstance(extra_body, dict) else {},
                main_runtime=runtime,
            )
            output = extract_content_or_reasoning(response)
        return {"output": str(output or "").strip()}

    def compact_context(
        self,
        instructions: str,
        user_input: str,
        profile: str | None = None,
        timeout: float = 120.0,
        main_runtime: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not str(user_input or "").strip():
            raise ValueError("context compaction input is required")
        with _profile_env(profile):
            _refresh_worker_profile_env()
            from agent.auxiliary_client import call_llm, extract_content_or_reasoning

            runtime = dict(main_runtime or {})
            extra_body = runtime.pop("request_overrides", {})
            response = call_llm(
                task="compression",
                provider=runtime.get("provider"),
                model=runtime.get("model"),
                base_url=runtime.get("base_url"),
                api_key=runtime.get("api_key"),
                api_mode=runtime.get("api_mode"),
                messages=[
                    {"role": "system", "content": str(instructions or "")},
                    {"role": "user", "content": str(user_input or "")[-500000:]},
                ],
                max_tokens=4000,
                temperature=0.1,
                timeout=max(5.0, min(float(timeout or 120.0), 300.0)),
                extra_body=extra_body if isinstance(extra_body, dict) else {},
                main_runtime=runtime,
            )
            output = extract_content_or_reasoning(response)
        return {"output": str(output or "").strip()}

    def dispatch_command(self, session_id: str, command: str, profile: str | None = None) -> dict[str, Any]:
        raw = str(command or "").strip()
        if raw.startswith("/"):
            raw = raw[1:].strip()
        if not raw:
            raise ValueError("command is required")

        parts = raw.split(maxsplit=1)
        name = parts[0].lstrip("/").strip().lower()
        arg = parts[1] if len(parts) > 1 else ""

        with _profile_env(profile):
            if name == "goal":
                return self._dispatch_goal_command(session_id, arg)
            if name == "subgoal":
                return self._dispatch_subgoal_command(session_id, arg)
            if name == "learn":
                try:
                    from agent.learn_prompt import build_learn_prompt
                except ImportError:
                    return {
                        "session_id": session_id,
                        "command": name,
                        "handled": False,
                        "type": "learn",
                        "message": "/learn requires a newer Hermes Agent runtime with agent.learn_prompt.",
                    }

                return {
                    "session_id": session_id,
                    "command": name,
                    "handled": True,
                    "type": "learn",
                    "message": build_learn_prompt(arg),
                }
            if name in {"reload-skills", "reload_skills"}:
                from agent.skill_commands import reload_skills

                result = reload_skills()
                return {
                    "session_id": session_id,
                    "command": name,
                    "handled": True,
                    "type": "reload-skills",
                    "action": "reload-skills",
                    **_jsonable(result),
                }

            try:
                try:
                    from agent.skill_bundles import (
                        build_bundle_invocation_message,
                        resolve_bundle_command_key,
                    )

                    bundle_key = resolve_bundle_command_key(name)
                    if bundle_key:
                        bundle_result = build_bundle_invocation_message(
                            bundle_key,
                            arg,
                            task_id=session_id,
                        )
                        if bundle_result:
                            message, loaded_names, missing_names = bundle_result
                            return {
                                "session_id": session_id,
                                "command": name,
                                "handled": True,
                                "type": "bundle",
                                "message": message,
                                "loaded": loaded_names,
                                "missing": missing_names,
                            }
                except ImportError:
                    pass

                from agent.skill_commands import (
                    build_skill_invocation_message,
                    resolve_skill_command_key,
                )

                key = resolve_skill_command_key(name)
                if key:
                    message = build_skill_invocation_message(
                        key,
                        arg,
                        task_id=session_id,
                        runtime_note=(
                            "If you need user clarification, call the clarify tool. "
                            "Do not output raw JSON question/choices payloads as the final response."
                        ),
                    )
                    if message:
                        return {
                            "session_id": session_id,
                            "command": name,
                            "handled": True,
                            "type": "skill",
                            "message": message,
                        }
            except Exception as exc:
                raise RuntimeError(f"skill command dispatch failed: {exc}") from exc

        return {
            "session_id": session_id,
            "command": name,
            "handled": False,
            "message": f"not a supported bridge command: /{name}",
        }

    def _goal_max_turns_from_config(self) -> int:
        try:
            from hermes_cli.config import load_config

            goals_cfg = (load_config() or {}).get("goals") or {}
            return int(goals_cfg.get("max_turns", 20) or 20)
        except Exception:
            return 20

    def _goal_manager(self, session_id: str):
        from hermes_cli.goals import GoalManager

        return GoalManager(
            session_id=session_id,
            default_max_turns=self._goal_max_turns_from_config(),
        )

    def _dispatch_goal_command(self, session_id: str, arg: str) -> dict[str, Any]:
        mgr = self._goal_manager(session_id)
        clean_arg = str(arg or "").strip()
        lower = clean_arg.lower()

        if not clean_arg or lower == "status":
            return {
                "session_id": session_id,
                "command": "goal",
                "handled": True,
                "type": "goal",
                "action": "goal_status",
                "message": mgr.status_line(),
            }

        if lower == "pause":
            state = mgr.pause(reason="user-paused")
            return {
                "session_id": session_id,
                "command": "goal",
                "handled": True,
                "type": "goal",
                "action": "pause",
                "message": f"⏸ Goal paused: {state.goal}" if state else "No goal set.",
                "clear_goal_continuations": True,
            }

        if lower == "resume":
            state = mgr.resume()
            prompt = mgr.next_continuation_prompt() if state else None
            return {
                "session_id": session_id,
                "command": "goal",
                "handled": True,
                "type": "goal",
                "action": "resume",
                "message": f"▶ Goal resumed: {state.goal}" if state else "No goal to resume.",
                "kickoff_prompt": prompt,
                "max_turns": state.max_turns if state else None,
            }

        if lower in {"clear", "stop", "done"}:
            had = mgr.has_goal()
            mgr.clear()
            return {
                "session_id": session_id,
                "command": "goal",
                "handled": True,
                "type": "goal",
                "action": "clear",
                "message": "✓ Goal cleared." if had else "No active goal.",
                "clear_goal_continuations": True,
            }

        try:
            state = mgr.set(clean_arg)
        except ValueError as exc:
            return {
                "session_id": session_id,
                "command": "goal",
                "handled": True,
                "type": "goal",
                "action": "set",
                "message": f"Invalid goal: {exc}",
            }

        return {
            "session_id": session_id,
            "command": "goal",
            "handled": True,
            "type": "goal",
            "action": "set",
            "message": (
                f"⊙ Goal set ({state.max_turns}-turn budget): {state.goal}\n"
                "After each turn, a judge model will check if the goal is done. "
                "Hermes keeps working until it is, you pause/clear it, or the budget is exhausted."
            ),
            "kickoff_prompt": state.goal,
            "max_turns": state.max_turns,
        }

    def _dispatch_subgoal_command(self, session_id: str, arg: str) -> dict[str, Any]:
        mgr = self._goal_manager(session_id)
        clean_arg = str(arg or "").strip()
        if not mgr.has_goal():
            return {
                "session_id": session_id,
                "command": "subgoal",
                "handled": True,
                "type": "goal",
                "action": "subgoal",
                "message": "No active goal. Set one with /goal <text>.",
            }

        if not clean_arg:
            return {
                "session_id": session_id,
                "command": "subgoal",
                "handled": True,
                "type": "goal",
                "action": "subgoal_status",
                "message": f"{mgr.status_line()}\n{mgr.render_subgoals()}",
            }

        tokens = clean_arg.split(None, 1)
        verb = tokens[0].lower()
        rest = tokens[1].strip() if len(tokens) > 1 else ""

        if verb == "remove":
            if not rest:
                message = "Usage: /subgoal remove <n>"
            else:
                try:
                    idx = int(rest.split()[0])
                    removed = mgr.remove_subgoal(idx)
                    message = f"✓ Removed subgoal {idx}: {removed}"
                except ValueError:
                    message = "/subgoal remove: <n> must be an integer (1-based index)."
                except (IndexError, RuntimeError) as exc:
                    message = f"/subgoal remove: {exc}"
            return {
                "session_id": session_id,
                "command": "subgoal",
                "handled": True,
                "type": "goal",
                "action": "subgoal_remove",
                "message": message,
            }

        if verb == "clear":
            try:
                prev = mgr.clear_subgoals()
                message = f"✓ Cleared {prev} subgoal{'s' if prev != 1 else ''}." if prev else "No subgoals to clear."
            except RuntimeError as exc:
                message = f"/subgoal clear: {exc}"
            return {
                "session_id": session_id,
                "command": "subgoal",
                "handled": True,
                "type": "goal",
                "action": "subgoal_clear",
                "message": message,
            }

        try:
            text = mgr.add_subgoal(clean_arg)
            idx = len(mgr.state.subgoals) if mgr.state else 0
            message = f"✓ Added subgoal {idx}: {text}"
        except (ValueError, RuntimeError) as exc:
            message = f"/subgoal: {exc}"

        return {
            "session_id": session_id,
            "command": "subgoal",
            "handled": True,
            "type": "goal",
            "action": "subgoal_add",
            "message": message,
        }

    def evaluate_goal(self, session_id: str, final_response: str, profile: str | None = None) -> dict[str, Any]:
        with _profile_env(profile):
            mgr = self._goal_manager(session_id)
            if not mgr.is_active():
                return {
                    "session_id": session_id,
                    "handled": True,
                    "active": False,
                    "should_continue": False,
                    "continuation_prompt": None,
                    "message": "",
                    "verdict": "inactive",
                }
            decision = mgr.evaluate_after_turn(str(final_response or ""), user_initiated=True)
            return {
                "session_id": session_id,
                "handled": True,
                "active": mgr.is_active(),
                **decision,
            }

    def pause_goal(self, session_id: str, reason: str, profile: str | None = None) -> dict[str, Any]:
        with _profile_env(profile):
            clean_reason = str(reason or "").strip() or "paused"
            mgr = self._goal_manager(session_id)
            state = mgr.pause(reason=clean_reason)
            return {
                "session_id": session_id,
                "command": "goal",
                "handled": True,
                "type": "goal",
                "action": "pause",
                "active": mgr.is_active(),
                "status": state.status if state else None,
                "reason": clean_reason,
                "message": f"⏸ Goal paused: {state.goal}" if state else "No goal set.",
                "clear_goal_continuations": True,
            }

    def get_result(self, run_id: str) -> dict[str, Any]:
        with self._lock:
            record = self._runs.get(run_id)
        if record is None:
            raise KeyError(f"unknown run: {run_id}")
        return {
            "run_id": record.run_id,
            "session_id": record.session_id,
            "status": record.status,
            "started_at": record.started_at,
            "ended_at": record.ended_at,
            "output": "".join(record.deltas),
            "deltas": list(record.deltas),
            "events": list(record.events),
            "result": record.result,
            "error": record.error,
        }

    def get_output(self, run_id: str, cursor: int = 0, event_cursor: int = 0) -> dict[str, Any]:
        with self._lock:
            record = self._runs.get(run_id)
        if record is None:
            raise KeyError(f"unknown run: {run_id}")
        cursor = max(0, int(cursor or 0))
        deltas = list(record.deltas)
        next_cursor = len(deltas)
        event_cursor = max(0, int(event_cursor or 0))
        events = list(record.events)
        new_events = _jsonable(events[event_cursor:])
        next_event_cursor = len(events)
        return {
            "run_id": record.run_id,
            "session_id": record.session_id,
            "status": record.status,
            "delta": "".join(deltas[cursor:]),
            "cursor": next_cursor,
            "output": "".join(deltas),
            "done": record.status != "running",
            "result": record.result if record.status != "running" else None,
            "error": record.error,
            "events": new_events,
            "event_cursor": next_event_cursor,
        }

    def destroy(self, session_id: str) -> dict[str, Any]:
        with self._lock:
            session = self._sessions.pop(session_id, None)
        if session is None:
            return {"session_id": session_id, "destroyed": False}
        if session.running and hasattr(session.agent, "interrupt"):
            try:
                session.agent.interrupt("Session destroyed")
            except Exception:
                pass
        return {"session_id": session_id, "destroyed": True}

    def destroy_all(self) -> dict[str, Any]:
        with self._lock:
            ids = list(self._sessions.keys())
        destroyed = []
        for sid in ids:
            result = self.destroy(sid)
            destroyed.append(result)
        return {"destroyed": len(destroyed)}

    def status(self, session_id: str) -> dict[str, Any]:
        with self._lock:
            session = self._sessions.get(session_id)
        if session is None:
            return {
                "session_id": session_id,
                "exists": False,
                "running": False,
                "message_count": 0,
            }
        with session.lock:
            return {
                "session_id": session_id,
                "exists": True,
                "running": session.running,
                "current_run_id": session.current_run_id,
                "created_at": session.created_at,
                "last_used_at": session.last_used_at,
                "message_count": len(session.history),
                "config": session.config,
            }

    def network_status(self, profile: str | None = None) -> dict[str, Any]:
        with _profile_env(profile):
            _ensure_agent_imports()
            enabled_toolsets = _load_enabled_toolsets()
            web_enabled = enabled_toolsets is None or "web" in enabled_toolsets
            browser_enabled = enabled_toolsets is None or "browser" in enabled_toolsets

            search_provider = None
            extract_provider = None
            search_ready = False
            extract_ready = False
            search_source = "unconfigured"
            search_detail = "tool_disabled" if not web_enabled else "provider_not_configured"
            extract_detail = "tool_disabled" if not web_enabled else "provider_not_configured"
            try:
                from tools import web_tools
                from agent.web_search_registry import (
                    get_active_extract_provider,
                    get_active_search_provider,
                )

                web_tools._ensure_web_plugins_loaded()
                search = get_active_search_provider()
                extract = get_active_extract_provider()
                web_config = web_tools._load_web_config()
                explicitly_configured = bool(
                    web_config.get("search_backend") or web_config.get("backend")
                )
                if search is not None:
                    search_provider = str(getattr(search, "name", "") or "") or None
                    try:
                        search_ready = web_enabled and bool(search.is_available())
                    except Exception:
                        search_ready = False
                    search_source = (
                        "configured"
                        if explicitly_configured
                        else "free"
                        if search_provider in {"ddgs", "brave-free", "searxng"}
                        else "automatic"
                    )
                    if not web_enabled:
                        search_detail = "tool_disabled"
                    elif search_ready and search_provider == "ddgs":
                        search_detail = "free_provider_ready"
                    elif search_ready:
                        search_detail = "ready"
                    else:
                        search_detail = "provider_unavailable"
                if extract is not None:
                    extract_provider = str(getattr(extract, "name", "") or "") or None
                    try:
                        extract_ready = web_enabled and bool(extract.is_available())
                    except Exception:
                        extract_ready = False
                    extract_detail = (
                        "ready"
                        if extract_ready
                        else "tool_disabled"
                        if not web_enabled
                        else "provider_unavailable"
                    )
            except Exception:
                if web_enabled:
                    search_detail = "provider_probe_failed"
                    extract_detail = "provider_probe_failed"

            browser_cli_ready = False
            chromium_ready = False
            browser_detail = "tool_disabled" if not browser_enabled else "browser_cli_missing"
            try:
                from tools.browser_tool import _chromium_installed, _find_agent_browser

                _find_agent_browser(validate=False)
                browser_cli_ready = True
                chromium_ready = bool(_chromium_installed())
                if not browser_enabled:
                    browser_detail = "tool_disabled"
                elif not chromium_ready:
                    browser_detail = "chromium_missing"
                else:
                    browser_detail = "ready"
            except Exception:
                if browser_enabled:
                    browser_detail = "browser_cli_missing"

            browser_ready = browser_enabled and browser_cli_ready and chromium_ready
            return {
                "profile": str(profile or os.environ.get("HERMES_AGENT_BRIDGE_WORKER_PROFILE") or "default"),
                "online_read_ready": bool(search_ready or browser_ready),
                "search": {
                    "enabled": web_enabled,
                    "ready": search_ready,
                    "provider": search_provider,
                    "source": search_source,
                    "detail": search_detail,
                },
                "extract": {
                    "enabled": web_enabled,
                    "ready": extract_ready,
                    "provider": extract_provider,
                    "detail": extract_detail,
                },
                "browser": {
                    "enabled": browser_enabled,
                    "ready": browser_ready,
                    "chromium_ready": chromium_ready,
                    "detail": browser_detail,
                },
                "checked_at": datetime.now(timezone.utc).isoformat(),
            }

    def list_sessions(self) -> dict[str, Any]:
        with self._lock:
            sessions = list(self._sessions.values())
        return {
            "sessions": [
                {
                    "session_id": s.session_id,
                    "running": s.running,
                    "current_run_id": s.current_run_id,
                    "created_at": s.created_at,
                    "last_used_at": s.last_used_at,
                    "message_count": len(s.history),
                    "config": s.config,
                }
                for s in sessions
            ]
        }
