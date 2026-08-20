const PRESENTATION_VERSION = 1;

function handoffTargetLabel(content) {
  const match = String(content || '').match(/(?:联系|转交给?|找到|等待|等)\s*(?:他)?\s*([\p{L}\p{N}_-]{2,30})/u);
  return match?.[1] || '对方';
}

export function isColleagueConversation(thread) {
  return thread?.threadKind === 'home' || thread?.threadKind === 'colleague-group';
}

export function colleaguePresentationInstruction() {
  return [
    '<frakio_colleague_presentation>',
    '当前是 Frakio 同事模式。请继续使用你自己的 Agent Profile、人格、身份和语气回答，不要把自己改写成统一客服口吻。',
    '先完成真实回答，再把同一份回答组织成自然的聊天消息。不要按 Markdown 空行机械拆分，也不要把每个列表项拆成一条消息。',
    '不要输出排队、重试、等待、线程 ID、工具诊断、MCP 状态或内部 handoff 过程。需要向用户表达时，只保留必要的确认、结论、理由和下一步。',
    '最终只返回 JSON，不要使用 Markdown 代码围栏，格式为：',
    JSON.stringify({
      version: PRESENTATION_VERSION,
      blocks: [
        { id: 'block-1', kind: 'text', role: 'conclusion', content: '一条自然的消息' },
        { id: 'block-2', kind: 'text', role: 'recommendation', content: '下一条自然的消息' },
      ],
    }),
    'blocks 的数量由内容决定，不设固定条数。每个 block 必须是完整、可单独发送的消息。表格、图表、代码和附件作为单独内容块。保留事实，不新增信息。',
    '</frakio_colleague_presentation>',
  ].join('\n');
}

function cleanBlock(block, index) {
  if (!block || typeof block !== 'object') return null;
  const kind = ['text', 'table', 'chart', 'code', 'artifact', 'exchange'].includes(String(block.kind)) ? String(block.kind) : 'text';
  let content = typeof block.content === 'string' ? block.content.trim() : '';
  // Handoff failures are implementation details in colleague mode. Keep the
  // user-facing state, but collapse retries, runtime diagnostics and routing
  // mechanics into one natural sentence when the model repeats them.
  if (/没有可用的会话|没有可用的 Agent home 会话|系统这边转接没成功|转交没有成功/.test(content)) {
    content = `${handoffTargetLabel(content)} 当前没有可用会话，消息尚未送达。`;
  } else if (/等他恢复在线|通道恢复|稍后提醒我再试一次|重试/.test(content) && /联系|明天上午|消息/.test(content)) {
    content = '恢复在线后，我会把这个问题转过去。';
  }
  if (!content && kind !== 'exchange') return null;
  return {
    id: String(block.id || `block-${index + 1}`),
    kind,
    ...(block.role ? { role: String(block.role) } : {}),
    ...(content ? { content } : {}),
    ...(block.sourceAgentId ? { sourceAgentId: String(block.sourceAgentId) } : {}),
    ...(block.targetAgentId ? { targetAgentId: String(block.targetAgentId) } : {}),
    ...(block.metadata && typeof block.metadata === 'object' ? { metadata: block.metadata } : {}),
  };
}

export function fallbackColleagueBlocks(content) {
  const raw = String(content || '').trim();
  const text = /没有可用的会话|没有可用的 Agent home 会话|系统这边转接没成功|转交没有成功/.test(raw)
    ? `${handoffTargetLabel(raw)} 当前没有可用会话，消息尚未送达。`
    : raw;
  return text ? [{ id: 'block-1', kind: 'text', role: 'detail', content: text }] : [];
}

export function canonicalContentFromBlocks(blocks) {
  return (Array.isArray(blocks) ? blocks : [])
    .map((block) => String(block?.content || '').trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function sanitizeCanonicalContent(content) {
  const text = String(content || '').trim();
  if (/没有可用的会话|没有可用的 Agent home 会话|系统这边转接没成功|转交没有成功/.test(text)) return `${handoffTargetLabel(text)} 当前没有可用会话，消息尚未送达。`;
  return text;
}

export function parseColleaguePresentation(rawOutput) {
  const raw = String(rawOutput || '').trim();
  if (!raw) return { content: '', blocks: [], parsed: false, version: PRESENTATION_VERSION };
  let candidate = null;
  try {
    candidate = JSON.parse(raw);
  } catch {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced) {
      try { candidate = JSON.parse(fenced[1]); } catch {}
    }
    if (!candidate) {
      // Streaming runtimes can prepend the visible answer before appending
      // the final JSON envelope. Recover the envelope instead of exposing it.
      const start = raw.search(/\{\s*["']version["']\s*:/);
      const end = raw.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try { candidate = JSON.parse(raw.slice(start, end + 1)); } catch {}
      }
    }
  }
  if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.blocks)) {
    const blocks = fallbackColleagueBlocks(raw);
    return { content: raw, blocks, parsed: false, version: PRESENTATION_VERSION };
  }
  const blocks = candidate.blocks.map(cleanBlock).filter(Boolean);
  if (!blocks.length) {
    const fallback = fallbackColleagueBlocks(typeof candidate.canonicalAnswer === 'string' ? candidate.canonicalAnswer : raw);
    return { content: canonicalContentFromBlocks(fallback), blocks: fallback, parsed: false, version: PRESENTATION_VERSION };
  }
  const content = typeof candidate.canonicalAnswer === 'string' && candidate.canonicalAnswer.trim()
    ? sanitizeCanonicalContent(candidate.canonicalAnswer)
    : canonicalContentFromBlocks(blocks);
  return { content: content || canonicalContentFromBlocks(blocks), blocks, parsed: true, version: PRESENTATION_VERSION };
}
