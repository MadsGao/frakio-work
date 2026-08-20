import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BillingBudget, BillingScopeSummary, BillingUsageEntry, Company, CompanyDiscussion, CompanyEvent, CompanyGoal, CompanyKnowledgeSnapshot, CompanyProject, CompanyRole, DiscussionMessage, DiscussionSnapshot, Employee, EmployeeExperience, EmployeeIdentityRevision, EmployeePresence, EmployeeProfile, GoalMetric, GoalRevision, GoalStatus, ProjectChangeRequest, ProjectDeliverable, ProjectLaunchOperation, ProjectMembership, ProjectMilestone, ProjectRevision, ProjectSnapshot, ProjectStatus } from '@frakio/contracts';
import { Activity, AlertTriangle, Archive, ArrowLeft, ArrowUp, ArrowUpRight, BookOpen, Briefcase, Building2, Check, ChevronRight, CircleCheckBig, CircleDollarSign, Database, FileText, Flag, FolderOpen, Link2, ListChecks, LoaderCircle, MessageCircle, Pause, Play, Plus, RefreshCw, Reply, Rocket, Save, Search, Send, Settings2, ShieldCheck, Target, Trash2, Unlink, Users, X } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { RichMarkdown } from './rich-content/RichMarkdown';

type CompanyCenterSnapshot = { company: Company; roles: CompanyRole[]; employees: Employee[] };
type CompanyOverviewSnapshot = {
  company: Company;
  roles: { filled: number; total: number; items: CompanyRole[] };
  employees: { active: number; working: number; blocked: number; items: Employee[] };
  goals: { active: number; atRisk: number; items: CompanyGoal[] };
  projects: { active: number; atRisk: number; items: CompanyProject[] };
  inbox: { pending: number; urgent: number; items: Array<{ id: string; title: string; summary: string; metadata?: { company?: { tab?: string; entityId?: string } } }> };
  operations: { queued: number; processing: number; failedAttempts: number };
  billing: BillingScopeSummary;
  recentEvents: CompanyEvent[];
};
type CompanySection = 'overview' | 'organization' | 'goals' | 'projects' | 'recruitment' | 'discussions' | 'knowledge' | 'billing';
type CompanyCloudAccount = { authenticated: boolean; profile: { displayName?: string; plan?: string } | null; wallet: { availableYuan: string; reservedMicroyuan: string; totalRechargeMicroyuan: string; totalBonusMicroyuan: string; totalSpentMicroyuan: string; monthSpentMicroyuan: string } | null; error?: string };
type CompanyCloudUsageRecord = { requestId: string; model: string; status: string; createdAt: string; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number; totalTokens?: number; retailDeductionMicroyuan?: string };
type CompanyCloudProps = { cloudAccount?: CompanyCloudAccount; cloudUsage?: CompanyCloudUsageRecord[]; onRefreshCloud?: () => void; onOpenWallet?: () => void };
type EmployeeDraft = Pick<EmployeeProfile, 'presenceOverride'>;

const presenceLabels: Record<EmployeePresence, string> = {
  available: '空闲',
  working: '工作中',
  waiting_approval: '等待审批',
  stopping: '停止中',
  waiting_config: '等待配置',
  paused: '已暂停',
  offline: '离线',
  archived: '已归档',
};

const roleDescriptions: Record<string, string> = {
  chief_assistant: '首席助理',
  ceo: 'CEO',
  recruiting_lead: '招聘负责人',
};

const companyEventLabels: Record<string, string> = {
  'company.role.assigned': '岗位成员已更新',
  'company.backup.created': '公司备份已创建',
  'company.recruitment.candidate_rejected': '招聘候选人已处理',
  'company.knowledge.initialized': '公司资料库已初始化',
  'company.discussion.message_posted': '讨论中有新消息',
  'company.discussion.opened': '公司讨论已发起',
  'company.discussion.resolved': '公司讨论已解决',
};

function companyEventLabel(type: string) {
  return companyEventLabels[type] || type.split('.').slice(1).join(' · ').replaceAll('_', ' ');
}

const swatches = {
  skinTone: ['#f2c6a0', '#dca47c', '#b97850', '#75452f'],
  hairColor: ['#1f2937', '#5b3a29', '#9a5b35', '#d7b56d'],
  background: ['#dce8e3', '#e8dfd5', '#dce3ed', '#eadde2', '#e5e3d5'],
};

async function companyRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || '请求失败（' + response.status + '）');
  return payload as T;
}

function employeeDraft(employee: Employee): EmployeeDraft {
  return {
    presenceOverride: employee.profile.presenceOverride,
  };
}

function EmployeeAvatar({ employee, size = 'md' }: { employee: Employee; size?: 'sm' | 'md' | 'lg' }) {
  const avatarUrl = String(employee.profile.avatarUrl || '');
  if (avatarUrl) return <span className={'employee-face employee-face-' + size}><img src={avatarUrl} alt="" /></span>;
  return <span className={'employee-face employee-face-' + size + ' employee-face-initial'} style={{ background: String(employee.profile.color || '#25715f') }} aria-hidden="true">{employee.name.slice(0, 1).toUpperCase()}</span>;
}

function StatusBadge({ presence = 'offline' }: { presence?: EmployeePresence }) {
  return <span className={'employee-presence is-' + presence}><i />{presenceLabels[presence]}</span>;
}

function CompanyDetailModal({
  open,
  title,
  subtitle,
  size = 'compact',
  onClose,
  onBackdropClose,
  bare = false,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  size?: 'compact' | 'wide' | 'workspace';
  onClose: () => void;
  onBackdropClose?: () => void;
  bare?: boolean;
  children: React.ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(<div className="company-detail-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) (onBackdropClose || onClose)(); }}>
    <section className={'company-detail-modal is-' + size} role="dialog" aria-modal="true" aria-label={title} onMouseDown={(event) => event.stopPropagation()}>
      {!bare && <header className="company-detail-modal-head">
        <div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
        <button className="icon-btn" onClick={onClose} aria-label={'关闭' + title}><X size={18} /></button>
      </header>}
      <div className="company-detail-modal-scroll">{children}</div>
    </section>
  </div>, document.body);
}

export function CompanyCenterPage({ onOpenAgent, initialTab = 'overview', focusId = '', cloudAccount, cloudUsage, onRefreshCloud, onOpenWallet }: { onOpenAgent: (agentId: string) => void; initialTab?: CompanySection; focusId?: string } & CompanyCloudProps) {
  const [section, setSection] = useState<CompanySection>(initialTab === 'recruitment' ? 'organization' : initialTab);
  const [localFocusId, setLocalFocusId] = useState(focusId);
  const [snapshot, setSnapshot] = useState<CompanyCenterSnapshot | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<Employee | null>(null);
  const [revisions, setRevisions] = useState<EmployeeIdentityRevision[]>([]);
  const [experiences, setExperiences] = useState<EmployeeExperience[]>([]);
  const [draft, setDraft] = useState<EmployeeDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [peopleTab, setPeopleTab] = useState<'active' | 'archived'>('active');
  const [presenceFilter, setPresenceFilter] = useState<'all' | EmployeePresence>('all');
  const [peopleQuery, setPeopleQuery] = useState('');

  async function load(preferredId = selectedId) {
    setLoading(true);
    setError('');
    try {
      const next = await companyRequest<CompanyCenterSnapshot>('/api/company/employees');
      setSnapshot(next);
      const employeeId = preferredId && next.employees.some((employee) => employee.id === preferredId) ? preferredId : '';
      setSelectedId(employeeId);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '公司资料加载失败。');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(''); }, []);
  useEffect(() => { setSection(initialTab === 'recruitment' ? 'organization' : initialTab); setLocalFocusId(focusId); }, [initialTab, focusId]);

  useEffect(() => {
    if (!detail || !draft) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeEmployeeDetail();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [detail, draft]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setDraft(null);
      setRevisions([]);
      setExperiences([]);
      return;
    }
    let cancelled = false;
    void Promise.all([
      companyRequest<{ employee: Employee; revisions: EmployeeIdentityRevision[] }>('/api/company/employees/' + encodeURIComponent(selectedId)),
      companyRequest<{ experiences: EmployeeExperience[] }>('/api/company/employees/' + encodeURIComponent(selectedId) + '/experiences'),
    ])
      .then((result) => {
        if (cancelled) return;
        setDetail(result[0].employee);
        setDraft(employeeDraft(result[0].employee));
        setRevisions(result[0].revisions || []);
        setExperiences(result[1].experiences || []);
      })
      .catch((loadError) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : '员工资料加载失败。');
      });
    return () => { cancelled = true; };
  }, [selectedId]);

  const assignedEmployeeIds = useMemo(
    () => new Set((snapshot?.roles || []).map((role) => role.employeeId).filter(Boolean)),
    [snapshot?.roles],
  );

  async function bindRole(role: CompanyRole, agentId: string) {
    setError('');
    try {
      await companyRequest('/api/company/roles/' + encodeURIComponent(role.slug), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId, expectedRevision: role.revision, idempotencyKey: 'company-ui-' + role.slug + '-' + Date.now() }),
      });
      await load(selectedId);
    } catch (bindError) {
      setError(bindError instanceof Error ? bindError.message : '岗位绑定失败。');
    }
  }

  async function saveEmployee() {
    if (!detail || !draft || saving) return;
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      const result = await companyRequest<{ employee: Employee; revisions: EmployeeIdentityRevision[] }>('/api/company/employees/' + encodeURIComponent(detail.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile: draft,
          expectedRevision: detail.revision,
          reason: 'employee_center_edit',
          idempotencyKey: 'employee-ui-' + detail.id + '-' + Date.now(),
        }),
      });
      setDetail(result.employee);
      setDraft(employeeDraft(result.employee));
      setRevisions(result.revisions || []);
      setSnapshot((current) => current
        ? { ...current, employees: current.employees.map((employee) => employee.id === result.employee.id ? result.employee : employee) }
        : current);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1800);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '员工资料保存失败。');
    } finally {
      setSaving(false);
    }
  }

  if (loading && !snapshot) return <div className="company-center-loading"><LoaderCircle className="spin" size={22} />加载公司资料</div>;
  if (!snapshot) return <div className="company-center-loading is-error">{error || '公司资料不可用。'}<button className="secondary-btn" onClick={() => void load('')}>重试</button></div>;

  const activeEmployees = snapshot.employees.filter((employee) => employee.employmentStatus !== 'archived');
  const archivedEmployees = snapshot.employees.filter((employee) => employee.employmentStatus === 'archived');
  const workingCount = activeEmployees.filter((employee) => employee.presence === 'working').length;
  const setupCount = activeEmployees.filter((employee) => employee.presence === 'waiting_config').length;
  const normalizedQuery = peopleQuery.trim().toLowerCase();
  const matchesPeopleQuery = (employee: Employee) => !normalizedQuery || [employee.name, employee.role, employee.agentId].some((value) => String(value || '').toLowerCase().includes(normalizedQuery));
  const visibleEmployees = (peopleTab === 'archived' ? archivedEmployees : activeEmployees)
    .filter((employee) => peopleTab === 'archived' || presenceFilter === 'all' || employee.presence === presenceFilter)
    .filter(matchesPeopleQuery)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const closeEmployeeDetail = () => { setSelectedId(''); setDetail(null); setDraft(null); };
  const requiredRoles = snapshot.roles.filter((role) => role.required);
  const verifiedExperiences = experiences.filter((experience) => ['verified', 'published'].includes(experience.status));
  const publishedExperiences = experiences.filter((experience) => experience.status === 'published');
  const verifiedProjectCount = new Set(verifiedExperiences.map((experience) => experience.projectId).filter(Boolean)).size;

  return <section className="company-center">
    <nav className="company-tabs" aria-label="公司视图">
      <button className={section === 'overview' ? 'is-active' : ''} onClick={() => { setLocalFocusId(''); setSection('overview'); }}><Activity size={15} />总览</button>
      <button className={section === 'organization' ? 'is-active' : ''} onClick={() => { setLocalFocusId(''); setSection('organization'); }}><Users size={15} />组织</button>
      <button className={section === 'projects' ? 'is-active' : ''} onClick={() => { setLocalFocusId(''); setSection('projects'); }}><Briefcase size={15} />工作</button>
      <button className={section === 'knowledge' ? 'is-active' : ''} onClick={() => { setLocalFocusId(''); setSection('knowledge'); }}><BookOpen size={15} />资料库</button>
      <button className={section === 'billing' ? 'is-active' : ''} onClick={() => { setLocalFocusId(''); setSection('billing'); }}><CircleDollarSign size={15} />成本</button>
    </nav>

    {section === 'overview' ? <CompanyOverview onOpenTab={(tab, id = '') => { setLocalFocusId(id); setSection(tab); }} focusId={localFocusId} /> : section === 'organization' ? <><div className="company-metrics" aria-label="公司状态">
      <div><Users size={17} /><span>员工</span><strong>{activeEmployees.length}</strong></div>
      <div><Activity size={17} /><span>工作中</span><strong>{workingCount}</strong></div>
      <div><Settings2 size={17} /><span>等待配置</span><strong>{setupCount}</strong></div>
    </div>

    <section className="founder-roles">
      <div className="company-section-heading"><h2>创始岗位</h2><span>{requiredRoles.filter((role) => role.employeeId).length}/{requiredRoles.length}</span></div>
      <div className="founder-role-grid">
        {requiredRoles.map((role) => <label className={'founder-role ' + (role.employeeId ? 'is-filled' : 'is-vacant')} key={role.id}>
          <span><i />{roleDescriptions[role.slug] || role.name}</span>
          <select value={role.employee?.agentId || ''} onChange={(event) => void bindRole(role, event.target.value)}>
            <option value="">岗位空缺</option>
            {activeEmployees
              .filter((employee) => employee.agentId && (!assignedEmployeeIds.has(employee.id) || employee.id === role.employeeId))
              .map((employee) => <option value={employee.agentId} key={employee.id}>{employee.name}</option>)}
          </select>
        </label>)}
      </div>
    </section>

    {error && <div className="company-inline-error">{error}</div>}

    <div className="employee-center-layout">
      <section className="employee-directory">
        <div className="company-section-heading"><div><h2>人员中心</h2><span className="section-count">{visibleEmployees.length}</span></div><span className="company-heading-actions">{section === 'organization' && <button className="icon-btn" onClick={() => void load(selectedId)} title="刷新公司资料" aria-label="刷新公司资料"><RefreshCw size={16} /></button>}</span></div>
        <div className="people-tabs" role="tablist" aria-label="人员类型">
          {([['active', '在职员工'], ['archived', '已归档']] as const).map(([id, label]) => <button key={id} role="tab" aria-selected={peopleTab === id} className={peopleTab === id ? 'is-active' : ''} onClick={() => { setPeopleTab(id); setPresenceFilter('all'); }}>{label}</button>)}
        </div>
        <div className="people-toolbar"><input value={peopleQuery} onChange={(event) => setPeopleQuery(event.target.value)} placeholder="搜索姓名、岗位或 Agent" aria-label="搜索人员" />{peopleTab === 'active' && <select value={presenceFilter} onChange={(event) => setPresenceFilter(event.target.value as 'all' | EmployeePresence)} aria-label="运行状态筛选"><option value="all">全部状态</option><option value="available">空闲</option><option value="working">工作中</option><option value="waiting_approval">等待审批</option><option value="waiting_config">等待配置</option><option value="stopping">停止中</option><option value="paused">已暂停</option><option value="offline">离线</option></select>}</div>
        <div className="employee-grid">
          {visibleEmployees.map((employee) => <button className={'employee-card ' + (selectedId === employee.id ? 'is-selected ' : '') + (employee.employmentStatus === 'archived' ? 'is-archived' : '')} key={employee.id} onClick={() => setSelectedId(employee.id)}>
            <EmployeeAvatar employee={employee} />
            <span className="employee-card-copy"><strong>{employee.name}</strong><small>{employee.role || '未定义岗位'}</small><StatusBadge presence={employee.presence} /></span>
            <span className="employee-load"><strong>{employee.load?.activeRuns || 0}</strong><small> 项运行</small></span>
          </button>)}
          {!visibleEmployees.length && <div className="people-empty">没有符合当前筛选条件的人员。</div>}
        </div>
      </section>

      {detail && draft && createPortal(<div className="employee-detail-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeEmployeeDetail(); }}>
        <div className="employee-detail-modal" role="dialog" aria-modal="true" aria-labelledby="employee-detail-modal-title" onMouseDown={(event) => event.stopPropagation()}>
          <div className="modal-head employee-detail-modal-head">
            <div><h2 id="employee-detail-modal-title">员工资料</h2><p>{detail.name} · 资料详情</p></div>
            <button className="icon-btn" onClick={closeEmployeeDetail} aria-label="关闭员工详情"><X size={18} /></button>
          </div>
          <div className="employee-detail-scroll">
          <div className="employee-detail-head">
            <EmployeeAvatar employee={detail} size="lg" />
            <div><h2>{detail.name}</h2><p>{detail.role || '未定义岗位'}</p><StatusBadge presence={detail.presence} /></div>
            {detail.agentId && <button className="secondary-btn employee-technical-settings" onClick={() => onOpenAgent(detail.agentId)}><Settings2 size={15} />头像与运行配置</button>}
          </div>

          <div className="employee-facts" aria-label="员工事实">
            <div><span>入职时间</span><strong>{new Date(detail.createdAt).toLocaleDateString('zh-CN')}</strong></div>
            <div><span>已验证项目</span><strong>{verifiedProjectCount}</strong></div>
            <div><span>当前运行</span><strong>{detail.load?.activeRuns || 0}</strong></div>
          </div>

          <div className="employee-form-grid">
            <label className="span-two"><span>做事方式（Agent Soul）</span><textarea value={String(detail.profile.soul || '')} readOnly rows={4} /><small>这是实际进入 Agent 运行上下文的行为定义。请通过“头像与运行配置”修改。</small></label>
            <label><span>状态</span><select value={draft.presenceOverride} onChange={(event) => setDraft({ ...draft, presenceOverride: event.target.value as EmployeeDraft['presenceOverride'] })}><option value="auto">自动</option><option value="paused">暂停</option><option value="offline">离线</option></select></label>
          </div>

          <div className="employee-detail-actions">
            <span>修订 {detail.revision}</span>
            <button className="secondary-btn" onClick={() => void saveEmployee()} disabled={saving}>
              {saving ? <LoaderCircle className="spin" size={15} /> : saved ? <Check size={15} /> : null}
              {saving ? '保存中' : saved ? '已保存' : '保存资料'}
            </button>
          </div>

          <div className="employee-revisions"><h3>身份历史</h3>{revisions.length
            ? revisions.slice(0, 6).map((revision) => <div key={revision.id}><span>v{revision.revision}</span><strong>{revision.reason === 'employee_center_edit' ? '员工资料更新' : revision.reason}</strong><time>{new Date(revision.createdAt).toLocaleString()}</time></div>)
            : <p>暂无修订</p>}</div>

          <div className="employee-experiences"><h3>成长 CV <span>v{Number(detail.profile.cv?.version || 0)}</span></h3>{publishedExperiences.length
            ? publishedExperiences.map((experience) => <article key={experience.id}><span><strong>{experience.title}</strong><em className="is-published">已发布</em></span><p>{experience.summary}</p>{experience.claimedOutcome && <p className="employee-experience-outcome">结果：{experience.claimedOutcome}</p>}<small>{experience.projectTitle || experience.projectId} · {experience.verifierName ? `验证方 ${experience.verifierName} · ` : ''}{experience.evidence.filter((item) => item.type || item.id || item.note).length} 项证据 · {new Date(experience.publishedAt || experience.updatedAt).toLocaleString()}</small></article>)
            : <p>完成并验证项目交付后，系统会在这里记录真实经历。</p>}</div>
          </div>
        </div>
      </div>, document.body)}
    </div></> : section === 'goals' ? <GoalCenter employees={activeEmployees} initialId={localFocusId} /> : section === 'projects' ? <ProjectCenter employees={activeEmployees} initialId={localFocusId} /> : section === 'discussions' ? <DiscussionCenter employees={activeEmployees} initialId={localFocusId} /> : section === 'knowledge' ? <KnowledgeCenter /> : <BillingCenter cloudAccount={cloudAccount} cloudUsage={cloudUsage} onRefreshCloud={onRefreshCloud} onOpenWallet={onOpenWallet} />}
  </section>;
}

function CompanyOverview({ onOpenTab, focusId }: { onOpenTab: (section: CompanySection, id?: string) => void; focusId?: string }) {
  const [snapshot, setSnapshot] = useState<CompanyOverviewSnapshot | null>(null);
  const [error, setError] = useState('');
  const [overviewPanel, setOverviewPanel] = useState<'work' | 'inbox' | 'queue'>('work');
  async function load() {
    try { setSnapshot(await companyRequest<CompanyOverviewSnapshot>('/api/company/overview')); setError(''); }
    catch (loadError) { setError(loadError instanceof Error ? loadError.message : '公司总览加载失败。'); }
  }
  useEffect(() => { void load(); }, [focusId]);
  if (!snapshot) return <div className="company-center-loading">{error || <><LoaderCircle className="spin" size={20} />加载公司总览</>}</div>;
  const go = (tab: CompanySection, id = '') => onOpenTab(tab, id);
  const panelTabs = [['work', '当前工作'], ['inbox', '待处理事项'], ['queue', '运营队列']] as const;
  return <section className="company-overview">
    {error && <div className="company-inline-error">{error}</div>}
    <div className="company-overview-stats">
      <button onClick={() => go('organization')}><span className="company-stat-icon"><Users size={17} /></span><span>岗位绑定</span><strong>{snapshot.roles.filled}/{snapshot.roles.total}</strong><small>基础岗位</small></button>
      <button onClick={() => go('organization')}><span className="company-stat-icon"><Activity size={17} /></span><span>工作中</span><strong>{snapshot.employees.working}</strong><small>{snapshot.employees.active} 位在职</small></button>
      <button onClick={() => go('projects')}><span className="company-stat-icon"><Briefcase size={17} /></span><span>活跃工作</span><strong>{snapshot.projects.active}</strong><small>{snapshot.projects.atRisk} 项风险</small></button>
      <button onClick={() => go('billing')}><span className="company-stat-icon"><CircleDollarSign size={17} /></span><span>本月成本</span><strong>{money(snapshot.billing.spent, snapshot.billing.currency)}</strong><small>{snapshot.billing.usageCount} 次调用</small></button>
    </div>
    <section className="company-overview-operations"><div className="company-overview-panel-tabs" role="tablist">{panelTabs.map(([id, label]) => <button key={id} role="tab" aria-selected={overviewPanel === id} className={overviewPanel === id ? 'is-active' : ''} onClick={() => setOverviewPanel(id)}>{label}</button>)}</div>{overviewPanel === 'work' && <div className="company-overview-panel-content">{snapshot.projects.items.slice(0, 8).map((project) => <div className="company-overview-row" key={project.id}><span><strong>{project.title}</strong><small>{project.status} · {project.progress || 0}%</small></span></div>)}{!snapshot.projects.items.length && <p className="goal-empty">暂无活跃工作。</p>}</div>}{overviewPanel === 'inbox' && <div className="company-overview-panel-content">{snapshot.inbox.items.slice(0, 6).map((item) => <div className="company-overview-row" key={item.id}><span><strong>{item.title}</strong><small>{item.summary}</small></span></div>)}{!snapshot.inbox.items.length && <p className="goal-empty">暂无待处理事项。</p>}</div>}{overviewPanel === 'queue' && <div className="company-overview-panel-content"><div className="company-overview-queue"><span><strong>{snapshot.operations.queued}</strong><small>排队</small></span><span><strong>{snapshot.operations.processing}</strong><small>处理中</small></span><span className={snapshot.operations.failedAttempts ? 'is-risk' : ''}><strong>{snapshot.operations.failedAttempts}</strong><small>失败重试</small></span></div></div>}</section>
    <section className="company-overview-events"><div className="company-section-heading"><h3>近期公司事件</h3><span>{snapshot.recentEvents.length}</span></div><div className="company-event-timeline">{snapshot.recentEvents.slice(0, 6).map((event) => <div key={event.id}><i /><span><strong>{companyEventLabel(event.type)}</strong><small>{event.aggregateType || 'company'} · {event.actorType || 'system'}</small></span><time>{new Date(event.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</time></div>)}</div></section>
  </section>;
}

function AvatarSwatches({ label, colors, value, onChange }: { label: string; colors: string[]; value: string; onChange: (value: string) => void }) {
  return <label><span>{label}</span><span className="employee-swatches">{colors.map((color) => <button type="button" aria-label={label + ' ' + color} className={value === color ? 'is-selected' : ''} style={{ background: color }} key={color} onClick={() => onChange(color)} />)}</span></label>;
}

type BillingNamedSummary = BillingScopeSummary & { title: string };
type BillingSnapshot = { company: BillingScopeSummary; projects: BillingNamedSummary[]; goals: BillingNamedSummary[]; employees: BillingNamedSummary[]; budgets: BillingBudget[]; recent: BillingUsageEntry[] };
type BudgetDraft = { scopeType: BillingBudget['scopeType']; scopeId: string; currency: 'USD' | 'CNY'; softLimit: string; hardLimit: string; hardEnabled: boolean; enabled: boolean };

const emptyBudgetDraft: BudgetDraft = { scopeType: 'company', scopeId: '', currency: 'USD', softLimit: '', hardLimit: '', hardEnabled: false, enabled: true };

function money(value: number, currency: string) {
  return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: currency || 'USD', minimumFractionDigits: value > 0 && value < 0.01 ? 4 : 2, maximumFractionDigits: 6 }).format(value || 0);
}

function tokenCount(value: number) {
  return new Intl.NumberFormat('zh-CN', { notation: value >= 100000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(value || 0);
}

function BillingCenter({ cloudAccount, cloudUsage = [], onRefreshCloud, onOpenWallet }: CompanyCloudProps) {
  const [period, setPeriod] = useState<'lifetime' | 'monthly'>('lifetime');
  const [view, setView] = useState<'overview' | 'usage' | 'wallet'>('overview');
  const [snapshot, setSnapshot] = useState<BillingSnapshot | null>(null);
  const [draft, setDraft] = useState<BudgetDraft>(emptyBudgetDraft);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  async function load(nextPeriod = period) {
    setError('');
    try {
      setSnapshot(await companyRequest<BillingSnapshot>('/api/company/billing?period=' + nextPeriod));
    } catch (loadError) { setError(loadError instanceof Error ? loadError.message : '成本数据加载失败。'); }
  }

  useEffect(() => { void load(period); }, [period]);

  const scopeOptions = useMemo(() => {
    if (!snapshot || draft.scopeType === 'company') return [];
    return draft.scopeType === 'project' ? snapshot.projects : draft.scopeType === 'goal' ? snapshot.goals : snapshot.employees;
  }, [draft.scopeType, snapshot]);

  useEffect(() => {
    if (draft.scopeType !== 'company' && !scopeOptions.some((item) => item.scopeId === draft.scopeId)) setDraft((current) => ({ ...current, scopeId: scopeOptions[0]?.scopeId || '' }));
  }, [draft.scopeType, draft.scopeId, scopeOptions]);

  function selectBudget(scopeType: BillingBudget['scopeType'], scopeId: string) {
    const budget = snapshot?.budgets.find((item) => item.scopeType === scopeType && item.scopeId === scopeId && item.period === period);
    setDraft({ scopeType, scopeId, currency: budget?.currency === 'CNY' ? 'CNY' : 'USD', softLimit: budget?.softLimit == null ? '' : String(budget.softLimit), hardLimit: budget?.hardLimit == null ? '' : String(budget.hardLimit), hardEnabled: Boolean(budget?.hardEnabled), enabled: budget?.status !== 'disabled' });
  }

  async function saveBudget() {
    if (busy || (draft.scopeType !== 'company' && !draft.scopeId)) return;
    const current = snapshot?.budgets.find((item) => item.scopeType === draft.scopeType && item.scopeId === draft.scopeId && item.period === period);
    setBusy('budget'); setError('');
    try {
      await companyRequest('/api/company/billing/budgets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...draft, period, status: draft.enabled ? 'active' : 'disabled', expectedRevision: current?.revision, idempotencyKey: 'billing-ui-' + crypto.randomUUID() }) });
      await load(period);
    } catch (saveError) { setError(saveError instanceof Error ? saveError.message : '预算保存失败。'); }
    finally { setBusy(''); }
  }

  if (!snapshot) return <div className="company-center-loading">{error || <><LoaderCircle className="spin" size={20} />加载成本数据</>}</div>;
  if (view !== 'overview') return <BillingSubpage view={view} onView={setView} account={cloudAccount} usage={cloudUsage} onRefreshCloud={onRefreshCloud} onOpenWallet={onOpenWallet} />;
  const groups: Array<[string, BillingNamedSummary[]]> = [['项目', snapshot.projects], ['目标', snapshot.goals], ['员工', snapshot.employees]];
  return <section className="billing-center">
    <div className="billing-toolbar"><div className="company-section-heading"><h2>成本中心</h2><span>模型价格 × 实际 Tokens</span></div><div className="billing-period" role="group" aria-label="成本周期"><button className={period === 'lifetime' ? 'is-active' : ''} onClick={() => setPeriod('lifetime')}>累计</button><button className={period === 'monthly' ? 'is-active' : ''} onClick={() => setPeriod('monthly')}>本月</button></div><button className="icon-btn" onClick={() => void load(period)} title="刷新" aria-label="刷新成本"><RefreshCw size={15} /></button></div>
    <BillingViewTabs view="overview" onView={setView} />
    {error && <div className="company-inline-error">{error}</div>}
    <div className="goal-summary-strip billing-summary"><div><CircleDollarSign size={16} /><span>公司成本</span><strong>{money(snapshot.company.spent, snapshot.company.currency)}</strong></div><div><Activity size={16} /><span>Tokens</span><strong>{tokenCount(snapshot.company.tokenTotal)}</strong></div><div><ListChecks size={16} /><span>调用</span><strong>{snapshot.company.usageCount}</strong></div><div><AlertTriangle size={16} /><span>价格未知</span><strong>{snapshot.company.unknownPriceCount}</strong></div></div>
    {(snapshot.company.softExceeded || snapshot.company.hardExceeded) && <div className={'billing-alert ' + (snapshot.company.hardExceeded ? 'is-hard' : '')}><AlertTriangle size={16} /><span>{snapshot.company.hardExceeded ? '公司硬预算已达到上限，新运行会被阻止。' : '公司成本已达到提醒阈值。'}</span></div>}
    <div className="billing-layout"><section className="billing-breakdown"><div className="company-section-heading"><h2>成本归属</h2><span>{snapshot.projects.length + snapshot.goals.length + snapshot.employees.length}</span></div><div className="billing-scope-groups">{groups.map(([label, rows]) => <section key={label}><h3>{label}</h3>{rows.length ? rows.map((row) => <button key={row.scopeType + row.scopeId} onClick={() => selectBudget(row.scopeType, row.scopeId)}><span><strong>{row.title}</strong><small>{tokenCount(row.tokenTotal)} Tokens · {row.usageCount} 次调用{row.unknownPriceCount ? ` · ${row.unknownPriceCount} 次价格未知` : ''}</small></span><em>{money(row.spent, row.currency)}</em></button>) : <p>暂无数据</p>}</section>)}</div></section>
      <aside className="billing-budget"><div className="company-section-heading"><h2>预算</h2><button className="icon-btn" onClick={() => selectBudget('company', '')} title="公司预算" aria-label="编辑公司预算"><Building2 size={14} /></button></div><label><span>范围</span><select value={draft.scopeType} onChange={(event) => { const scopeType = event.target.value as BillingBudget['scopeType']; const first = scopeType === 'project' ? snapshot.projects[0]?.scopeId : scopeType === 'goal' ? snapshot.goals[0]?.scopeId : scopeType === 'employee' ? snapshot.employees[0]?.scopeId : ''; selectBudget(scopeType, first || ''); }}><option value="company">公司</option><option value="project">项目</option><option value="goal">目标</option><option value="employee">员工</option></select></label>{draft.scopeType !== 'company' && <label><span>对象</span><select value={draft.scopeId} onChange={(event) => selectBudget(draft.scopeType, event.target.value)}>{scopeOptions.map((item) => <option key={item.scopeId} value={item.scopeId}>{item.title}</option>)}</select></label>}<label><span>币种</span><select value={draft.currency} onChange={(event) => setDraft({ ...draft, currency: event.target.value as 'USD' | 'CNY' })}><option value="USD">USD</option><option value="CNY">CNY</option></select></label><label><span>提醒阈值</span><input type="number" min="0" step="0.01" inputMode="decimal" value={draft.softLimit} onChange={(event) => setDraft({ ...draft, softLimit: event.target.value })} placeholder="不提醒" /></label><label><span>硬预算</span><input type="number" min="0" step="0.01" inputMode="decimal" value={draft.hardLimit} onChange={(event) => setDraft({ ...draft, hardLimit: event.target.value })} placeholder="不限制" /></label><label className="billing-toggle"><input type="checkbox" checked={draft.hardEnabled} onChange={(event) => setDraft({ ...draft, hardEnabled: event.target.checked })} /><span>达到硬预算后停止新运行</span></label><label className="billing-toggle"><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /><span>启用当前预算</span></label><button className="secondary-btn" onClick={() => void saveBudget()} disabled={Boolean(busy) || (draft.scopeType !== 'company' && !draft.scopeId)}>{busy === 'budget' ? <LoaderCircle className="spin" size={14} /> : <Save size={14} />}保存预算</button></aside></div>
    <section className="billing-recent"><div className="company-section-heading"><h2>最近调用</h2><span>{snapshot.recent.length}</span></div><div className="billing-recent-list">{snapshot.recent.length ? snapshot.recent.map((entry) => <div key={entry.id}><span><strong>{entry.modelId || entry.providerId || '未知模型'}</strong><small>{new Date(entry.createdAt).toLocaleString()} · {tokenCount(entry.totalTokens)} Tokens · {entry.projectId ? '项目调用' : '公司调用'}</small></span><em>{entry.costTotal === null ? '价格未知' : money(entry.costTotal, entry.currency)}</em></div>) : <p>还没有模型用量。</p>}</div></section>
  </section>;
}

type BillingUsageRow = { createdAt?: string; provider?: string; modelName?: string; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number; totalTokens?: number; totalCost?: number; status?: string };

function BillingUsageTrend({ rows }: { rows: BillingUsageRow[] }) {
  const points = useMemo(() => {
    const byDay = new Map<string, { label: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number }>();
    rows.forEach((row) => {
      if (!row.createdAt) return;
      const date = new Date(row.createdAt);
      if (Number.isNaN(date.getTime())) return;
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      const key = `${date.getFullYear()}-${month}-${day}`;
      const current = byDay.get(key) || { label: `${month}/${day}`, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
      current.inputTokens += Number(row.inputTokens || 0);
      current.outputTokens += Number(row.outputTokens || 0);
      current.cacheReadTokens += Number(row.cacheReadTokens || 0);
      current.cacheCreationTokens += Number(row.cacheCreationTokens || 0);
      byDay.set(key, current);
    });
    return [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-31).map(([, point]) => point);
  }, [rows]);
  return <section className="billing-usage-trend"><div className="company-section-heading"><h2>调用趋势</h2><span>按天统计</span></div><div className="billing-usage-chart" aria-label="调用趋势图">{points.length ? <ResponsiveContainer width="100%" height={250}><AreaChart data={points} margin={{ top: 8, right: 10, left: 0, bottom: 6 }}><defs><linearGradient id="billingInputFill" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#3b82f6" stopOpacity={0.18} /><stop offset="95%" stopColor="#3b82f6" stopOpacity={0} /></linearGradient><linearGradient id="billingOutputFill" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#22c55e" stopOpacity={0.18} /><stop offset="95%" stopColor="#22c55e" stopOpacity={0} /></linearGradient></defs><CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--settings-chart-grid)" opacity={0.72} /><XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: 'var(--settings-chart-axis)', fontSize: 10 }} minTickGap={22} /><YAxis axisLine={false} tickLine={false} width={42} tick={{ fill: 'var(--settings-chart-axis)', fontSize: 10 }} tickFormatter={(value) => `${Math.round(Number(value) / 1000)}k`} /><Tooltip /><Legend verticalAlign="bottom" height={28} wrapperStyle={{ fontSize: 10 }} /><Area type="monotone" dataKey="inputTokens" name="输入 Tokens" stroke="#3b82f6" fill="url(#billingInputFill)" strokeWidth={2} dot={false} /><Area type="monotone" dataKey="outputTokens" name="输出 Tokens" stroke="#22c55e" fill="url(#billingOutputFill)" strokeWidth={2} dot={false} /><Area type="monotone" dataKey="cacheCreationTokens" name="缓存创建" stroke="#f97316" fill="none" strokeWidth={2} dot={false} /><Area type="monotone" dataKey="cacheReadTokens" name="缓存读取" stroke="#a855f7" fill="none" strokeWidth={2} dot={false} /></AreaChart></ResponsiveContainer> : <p className="people-empty">暂无趋势数据。</p>}</div></section>;
}

function BillingViewTabs({ view, onView }: { view: 'overview' | 'usage' | 'wallet'; onView: (view: 'overview' | 'usage' | 'wallet') => void }) {
  return <div className="billing-view-tabs" role="tablist" aria-label="成本视图"><button role="tab" aria-selected={view === 'overview'} className={view === 'overview' ? 'is-active' : ''} onClick={() => onView('overview')}>成本总览</button><button role="tab" aria-selected={view === 'usage'} className={view === 'usage' ? 'is-active' : ''} onClick={() => onView('usage')}>用量明细</button><button role="tab" aria-selected={view === 'wallet'} className={view === 'wallet' ? 'is-active' : ''} onClick={() => onView('wallet')}>钱包与余额</button></div>;
}

function BillingSubpage({ view, onView, account, usage, onRefreshCloud, onOpenWallet }: { view: 'usage' | 'wallet'; onView: (view: 'overview' | 'usage' | 'wallet') => void; account?: CompanyCloudAccount; usage: CompanyCloudUsageRecord[]; onRefreshCloud?: () => void; onOpenWallet?: () => void }) {
  const [monitoring, setMonitoring] = useState<{ usage?: { totalRequests?: number; totalTokens?: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number; entries?: BillingUsageRow[] } } | null>(null);
  const [pageSize, setPageSize] = useState(20);
  const loadMonitoring = () => void fetch('/api/monitoring/summary').then((response) => response.json()).then(setMonitoring).catch(() => setMonitoring(null));
  useEffect(() => { if (view === 'usage') loadMonitoring(); }, [view]);
  const usageSummary = monitoring?.usage;
  const cloudTokens = usage.reduce((sum, entry) => sum + Number(entry.totalTokens || 0), 0);
  const rows: BillingUsageRow[] = [...(usageSummary?.entries || []).slice().reverse(), ...usage.map((entry) => ({ createdAt: entry.createdAt, provider: 'Frakio Cloud', modelName: entry.model, inputTokens: entry.inputTokens, outputTokens: entry.outputTokens, cacheReadTokens: entry.cacheReadTokens, cacheCreationTokens: entry.cacheCreationTokens, totalTokens: entry.totalTokens, totalCost: Number(entry.retailDeductionMicroyuan || 0) / 1_000_000, status: entry.status }))].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const wallet = account?.wallet;
  if (view === 'usage') return <section className="billing-center billing-subpage"><div className="billing-toolbar"><div className="company-section-heading"><h2>成本中心</h2><span>本地与 Frakio Cloud 合并记录</span></div><button className="icon-btn" onClick={loadMonitoring} title="刷新" aria-label="刷新"><RefreshCw size={15} /></button></div><BillingViewTabs view={view} onView={onView} /><div className="billing-content"><div className="billing-summary usage-summary"><div><span>总请求数</span><strong>{formatCompanyNumber(Number(usageSummary?.totalRequests || usage.length))}</strong></div><div><span>总 Tokens</span><strong>{formatCompanyNumber(Number(usageSummary?.totalTokens || 0) + cloudTokens)}</strong></div><div><span>输入 Tokens</span><strong>{formatCompanyNumber(Number(usageSummary?.inputTokens || 0))}</strong></div><div><span>输出 Tokens</span><strong>{formatCompanyNumber(Number(usageSummary?.outputTokens || 0))}</strong></div><div><span>缓存读取</span><strong>{formatCompanyNumber(Number(usageSummary?.cacheReadTokens || 0))}</strong></div></div><BillingUsageTrend rows={rows} /><section className="usage-detail-table"><div className="company-section-heading"><div><h2>最近用量</h2><span className="section-count">{rows.length}</span></div><label className="usage-page-size"><span>每页</span><select aria-label="每页显示条数" value={pageSize} onChange={(event) => setPageSize(Number(event.target.value))}><option value={20}>20 条</option><option value={50}>50 条</option><option value={100}>100 条</option></select></label></div><div className="usage-detail-scroll"><table><thead><tr><th>时间</th><th>来源</th><th>模型</th><th>输入</th><th>输出</th><th>缓存读取</th><th>缓存创建</th><th>总 Tokens</th><th>费用</th><th>状态</th></tr></thead><tbody>{rows.slice(0, pageSize).map((row, index) => <tr key={`${row.createdAt}-${row.modelName}-${index}`}><td>{row.createdAt ? new Date(row.createdAt).toLocaleString('zh-CN') : '-'}</td><td>{row.provider || '本地'}</td><td>{row.modelName || '未知模型'}</td><td>{row.inputTokens == null ? '-' : formatCompanyNumber(Number(row.inputTokens))}</td><td>{row.outputTokens == null ? '-' : formatCompanyNumber(Number(row.outputTokens))}</td><td>{row.cacheReadTokens == null ? '-' : formatCompanyNumber(Number(row.cacheReadTokens))}</td><td>{row.cacheCreationTokens == null ? '-' : formatCompanyNumber(Number(row.cacheCreationTokens))}</td><td>{row.totalTokens == null ? '-' : formatCompanyNumber(Number(row.totalTokens))}</td><td>{row.totalCost ? money(Number(row.totalCost), row.provider === 'Frakio Cloud' ? 'CNY' : 'USD') : '未结算'}</td><td>{row.status || '已记录'}</td></tr>)}</tbody></table>{!rows.length && <p className="people-empty">当前没有用量明细。</p>}</div></section></div></section>;
  if (view === 'wallet') return <section className="billing-center billing-subpage"><div className="billing-toolbar"><div className="company-section-heading"><h2>成本中心</h2><span>Frakio Cloud 账户资金</span></div><button className="icon-btn" onClick={onRefreshCloud} title="刷新" aria-label="刷新"><RefreshCw size={15} /></button></div><BillingViewTabs view={view} onView={onView} /><div className="billing-content"><div className="wallet-panel-head"><div><span>Frakio Cloud</span><h2>钱包与余额</h2><p>{account?.authenticated ? `${account.profile?.displayName || 'Frakio 用户'} · ${account.profile?.plan === 'pro' ? 'Pro' : '普通用户'}` : '登录后查看 Cloud 余额、消费和充值记录。'}</p></div><div><button className="icon-btn" onClick={onRefreshCloud} title="刷新钱包" aria-label="刷新钱包"><RefreshCw size={15} /></button>{!account?.authenticated && <button className="secondary-btn" onClick={onOpenWallet}>打开钱包</button>}</div></div>{account?.error && <div className="company-inline-error">{account.error}</div>}<div className="wallet-summary-grid"><div><span>可用余额</span><strong>¥{wallet?.availableYuan || '0.000000'}</strong></div><div><span>冻结余额</span><strong>¥{wallet ? formatCloudMicro(wallet.reservedMicroyuan) : '0.000000'}</strong></div><div><span>累计充值</span><strong>¥{wallet ? formatCloudMicro(wallet.totalRechargeMicroyuan) : '0.000000'}</strong></div><div><span>累计赠送</span><strong>¥{wallet ? formatCloudMicro(wallet.totalBonusMicroyuan) : '0.000000'}</strong></div><div><span>累计消费</span><strong>¥{wallet ? formatCloudMicro(wallet.totalSpentMicroyuan) : '0.000000'}</strong></div><div><span>本月消费</span><strong>¥{wallet ? formatCloudMicro(wallet.monthSpentMicroyuan) : '0.000000'}</strong></div></div><section className="wallet-usage-summary"><div className="company-section-heading"><h2>最近 Cloud 调用</h2><span>{usage.length}</span></div>{usage.slice(0, 8).map((entry) => <div key={entry.requestId}><span><strong>{entry.model}</strong><small>{new Date(entry.createdAt).toLocaleString('zh-CN')} · {formatCompanyNumber(Number(entry.totalTokens || 0))} Tokens</small></span><em>{entry.status === 'settled' ? money(Number(entry.retailDeductionMicroyuan || 0) / 1_000_000, 'CNY') : '待结算'}</em></div>)}{!usage.length && <p className="people-empty">暂无 Cloud 调用记录。</p>}</section></div></section>;
}

function formatCompanyNumber(value: number) { return new Intl.NumberFormat('zh-CN', { notation: value >= 100000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(value || 0); }
function formatCloudMicro(value: string) { return (Number(value || 0) / 1_000_000).toFixed(6); }

type KnowledgeSearchResult = { relativePath: string; summary: string; citation?: string; updatedAt?: string; contentHash?: string; frontmatter?: { project_revision?: number; project_status?: string }; sourceVaultId: string; sourceVaultName: string; sourceScope: 'company' | 'project'; sourceProjectId: string };
type KnowledgeMigrationEntry = { vaultId: string; name: string; kind: string; path: string; suggestedScope: 'company' | 'project'; suggestedProjectId: string; defaultMode: 'read_only' };
type KnowledgeMaintenanceDetail = {
  config: { managementMode: string; autonomy: string; trustedRulePaths: string[]; maintenanceRulePaths: string[] };
  stats: { pending: number; issues: number };
  recentOperations: Array<{ id: string; summary: string; kind: string; status: string; createdAt: string; rolledBackAt?: string | null; files: Array<{ relativePath: string }> }>;
  recentJobs: Array<{ id: string; kind: string; status: string; updatedAt: string; error?: string }>;
  sources: Array<{ id: string; title: string; origin?: string; kind: string; status: string }>;
  issues: Array<{ id: string; message: string; relativePath?: string; code: string; severity: string }>;
};
type KnowledgeFile = { relativePath: string; name: string; directory: string };
type KnowledgeFilePreview = { relativePath: string; content: string; body?: string; vaultId: string; sourceName: string };
type KnowledgeTreeDirectory = { name: string; path: string; directories: Map<string, KnowledgeTreeDirectory>; files: KnowledgeFile[] };

function knowledgeLastFileKey(vaultId: string, projectId: string) {
  return `frakio.company.knowledge.last-file.${vaultId}.${projectId || 'company'}`;
}

function readLastKnowledgeFile(vaultId: string, projectId: string) {
  try { return window.localStorage.getItem(knowledgeLastFileKey(vaultId, projectId)) || ''; } catch { return ''; }
}

function rememberKnowledgeFile(vaultId: string, projectId: string, relativePath: string) {
  try { window.localStorage.setItem(knowledgeLastFileKey(vaultId, projectId), relativePath); } catch { /* Reading still works when storage is unavailable. */ }
}

function CompanyKnowledgeFileTree({ files, selectedPath, onOpen }: { files: KnowledgeFile[]; selectedPath: string; onOpen: (relativePath: string) => void }) {
  const tree = useMemo(() => {
    const root: KnowledgeTreeDirectory = { name: '', path: '', directories: new Map(), files: [] };
    for (const file of files) {
      const parts = file.relativePath.split('/').filter(Boolean);
      const fileName = parts.pop() || file.name;
      let current = root;
      for (const part of parts) {
        const path = current.path ? `${current.path}/${part}` : part;
        if (!current.directories.has(part)) current.directories.set(part, { name: part, path, directories: new Map(), files: [] });
        current = current.directories.get(part)!;
      }
      current.files.push({ ...file, name: fileName });
    }
    return root;
  }, [files]);

  const renderDirectory = (directory: KnowledgeTreeDirectory, depth: number): React.ReactNode => {
    const containsSelection = Boolean(selectedPath && (selectedPath === directory.path || selectedPath.startsWith(directory.path + '/')));
    return <details className="knowledge-tree-directory" key={directory.path} open={depth === 0 || containsSelection}>
      <summary style={{ paddingLeft: `${8 + depth * 14}px` }}><ChevronRight className="knowledge-tree-chevron" size={13} /><FolderOpen size={14} /><span>{directory.name}</span></summary>
      {[...directory.directories.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')).map((child) => renderDirectory(child, depth + 1))}
      {directory.files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')).map((file) => <button style={{ paddingLeft: `${23 + depth * 14}px` }} className={selectedPath === file.relativePath ? 'selected' : ''} key={file.relativePath} onClick={() => onOpen(file.relativePath)} title={file.relativePath}><FileText size={14} /><span>{file.name}</span></button>)}
    </details>;
  };

  return <div className="knowledge-file-tree">
    {[...tree.directories.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')).map((directory) => renderDirectory(directory, 0))}
    {tree.files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')).map((file) => <button className={selectedPath === file.relativePath ? 'selected' : ''} key={file.relativePath} onClick={() => onOpen(file.relativePath)} title={file.relativePath}><FileText size={14} /><span>{file.name}</span></button>)}
  </div>;
}

function CompanyKnowledgeSearchResults({ results, onOpen }: { results: KnowledgeSearchResult[]; onOpen: (result: KnowledgeSearchResult) => void }) {
  return <div className="company-knowledge-search-results">
    <div className="company-section-heading"><h2>检索结果</h2><span>{results.length}</span></div>
    {results.length ? results.map((result, index) => <button key={result.sourceVaultId + result.relativePath + index} onClick={() => onOpen(result)}><FileText size={14} /><span><strong>{result.relativePath}</strong><small>{result.sourceVaultName}{result.frontmatter?.project_revision ? ` · 项目修订 ${result.frontmatter.project_revision}` : ''}{result.updatedAt ? ` · ${new Date(result.updatedAt).toLocaleString()}` : ''}</small><p>{result.summary}</p><small>{result.citation || `[[${result.relativePath.replace(/\.md$/i, '')}]]`}</small></span><ChevronRight size={14} /></button>) : <p>没有匹配的资料。</p>}
  </div>;
}

function projectKnowledgePrefix(project: CompanyProject | undefined) {
  const readable = String(project?.title || '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').slice(0, 100).replace(/[. ]+$/g, '');
  const identity = String(project?.id || '').replace(/^project_/, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  return readable ? `03_项目/${readable}${identity ? `--${identity}` : ''}` : '';
}

function KnowledgeCenter() {
  const [snapshot, setSnapshot] = useState<CompanyKnowledgeSnapshot | null>(null);
  const [projects, setProjects] = useState<CompanyProject[]>([]);
  const [projectId, setProjectId] = useState('');
  const [query, setQuery] = useState('');
  const [searchedQuery, setSearchedQuery] = useState('');
  const [results, setResults] = useState<KnowledgeSearchResult[]>([]);
  const [fact, setFact] = useState('');
  const [migration, setMigration] = useState<KnowledgeMigrationEntry[]>([]);
  const [showMigration, setShowMigration] = useState(false);
  const [view, setView] = useState<'content' | 'memory' | 'maintenance'>('content');
  const [files, setFiles] = useState<KnowledgeFile[]>([]);
  const [preview, setPreview] = useState<KnowledgeFilePreview | null>(null);
  const [maintenance, setMaintenance] = useState<KnowledgeMaintenanceDetail | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  async function load(scopeProjectId = projectId) {
    setError('');
    try {
      const [knowledge, projectPayload] = await Promise.all([
        companyRequest<CompanyKnowledgeSnapshot>('/api/company/knowledge' + (scopeProjectId ? '?projectId=' + encodeURIComponent(scopeProjectId) : '')),
        companyRequest<{ projects: CompanyProject[] }>('/api/company/projects'),
      ]);
      setSnapshot(knowledge);
      setProjects(projectPayload.projects || []);
    } catch (loadError) { setError(loadError instanceof Error ? loadError.message : '公司资料库加载失败。'); }
  }

  useEffect(() => { void load(''); }, []);
  useEffect(() => {
    if (!snapshot?.vault.id) return;
    void Promise.all([
      companyRequest<{ files: KnowledgeFile[] }>(`/api/vaults/${encodeURIComponent(snapshot.vault.id)}/tree`),
      companyRequest<KnowledgeMaintenanceDetail>(`/api/vaults/${encodeURIComponent(snapshot.vault.id)}`),
    ]).then(([tree, detail]) => { setFiles(tree.files || []); setMaintenance(detail); }).catch((loadError) => setError(loadError instanceof Error ? loadError.message : '资料库维护信息读取失败。'));
  }, [snapshot?.vault.id, snapshot?.vault.lastIndexedAt, projectId]);

  const selectedProjectPrefix = projectKnowledgePrefix(projects.find((project) => project.id === projectId));
  const visibleFiles = useMemo(() => files.filter((file) => !projectId || (selectedProjectPrefix && (file.relativePath === selectedProjectPrefix || file.relativePath.startsWith(selectedProjectPrefix + '/')))), [files, projectId, selectedProjectPrefix]);

  useEffect(() => {
    const vaultId = snapshot?.vault.id || '';
    if (!vaultId || !visibleFiles.length) { setPreview(null); return; }
    const remembered = readLastKnowledgeFile(vaultId, projectId);
    const next = visibleFiles.find((file) => file.relativePath === remembered) || visibleFiles[0];
    void openFile(next.relativePath, vaultId);
  }, [snapshot?.vault.id, projectId, visibleFiles]);

  async function openFile(relativePath: string, sourceVaultId = snapshot?.vault.id || '', sourceName = '') {
    if (!sourceVaultId) return;
    try {
      const payload = await companyRequest<{ file: { relativePath: string; content: string; body?: string } }>(`/api/vaults/${encodeURIComponent(sourceVaultId)}/file?path=${encodeURIComponent(relativePath)}`);
      setPreview({ ...payload.file, vaultId: sourceVaultId, sourceName });
      if (sourceVaultId === snapshot?.vault.id) rememberKnowledgeFile(sourceVaultId, projectId, relativePath);
    } catch (openError) { setError(openError instanceof Error ? openError.message : '资料库文件读取失败。'); }
  }

  async function selectProject(value: string) {
    setProjectId(value); setResults([]); setQuery(''); setSearchedQuery(''); setPreview(null); await load(value);
  }

  function openSearchResult(result: KnowledgeSearchResult) {
    setView('content');
    void openFile(result.relativePath, result.sourceVaultId, result.sourceVaultName);
  }

  async function search() {
    if (!query.trim() || busy) return;
    setBusy('search'); setError('');
    try {
      const params = new URLSearchParams({ q: query.trim() });
      if (projectId) params.set('projectId', projectId);
      const payload = await companyRequest<{ results: KnowledgeSearchResult[] }>('/api/company/knowledge/search?' + params.toString());
      setSearchedQuery(query.trim());
      setResults(payload.results || []);
    } catch (searchError) { setError(searchError instanceof Error ? searchError.message : '资料库检索失败。'); }
    finally { setBusy(''); }
  }

  async function addMemory() {
    if (!fact.trim() || busy) return;
    setBusy('memory'); setError('');
    try {
      await companyRequest('/api/company/knowledge/memories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idempotencyKey: 'knowledge-ui-' + Date.now(), scope: projectId ? 'project' : 'company', projectId, fact: fact.trim(), kind: projectId ? 'project_fact' : 'company_fact', origin: 'user', userConfirmed: true, confidence: 0.95 }) });
      setFact(''); await load(projectId);
    } catch (memoryError) { setError(memoryError instanceof Error ? memoryError.message : '记忆保存失败。'); }
    finally { setBusy(''); }
  }

  async function confirmMemory(memoryId: string) {
    setBusy('confirm-' + memoryId); setError('');
    try {
      await companyRequest(`/api/company/knowledge/memories/${encodeURIComponent(memoryId)}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confidence: 0.9 }) });
      await load(projectId);
    } catch (confirmError) { setError(confirmError instanceof Error ? confirmError.message : '记忆确认失败。'); }
    finally { setBusy(''); }
  }

  async function openMigration() {
    setShowMigration((value) => !value);
    if (showMigration || migration.length) return;
    try {
      const payload = await companyRequest<{ entries: KnowledgeMigrationEntry[] }>('/api/company/knowledge/migration/preview');
      setMigration(payload.entries || []);
    } catch (migrationError) { setError(migrationError instanceof Error ? migrationError.message : '旧资料库检查失败。'); }
  }

  async function connectSource(entry: KnowledgeMigrationEntry) {
    const scope = projectId ? 'project' : 'company';
    setBusy('source-' + entry.vaultId); setError('');
    try {
      await companyRequest('/api/company/knowledge/migration/commit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idempotencyKey: 'knowledge-source-ui-' + Date.now(), sources: [{ vaultId: entry.vaultId, scope, projectId: scope === 'project' ? projectId : '' }] }) });
      await load(projectId);
    } catch (connectError) { setError(connectError instanceof Error ? connectError.message : '资料库来源连接失败。'); }
    finally { setBusy(''); }
  }

  async function disconnectSource(sourceId: string) {
    setBusy('disconnect-' + sourceId); setError('');
    try {
      await companyRequest(`/api/company/knowledge/sources/${encodeURIComponent(sourceId)}/disconnect`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      await load(projectId);
    } catch (disconnectError) { setError(disconnectError instanceof Error ? disconnectError.message : '资料库来源断开失败。'); }
    finally { setBusy(''); }
  }

  async function runMaintenanceAction(key: string, endpoint: string) {
    if (!snapshot?.vault.id) return;
    setBusy(key); setError('');
    try {
      await companyRequest(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      setMaintenance(await companyRequest<KnowledgeMaintenanceDetail>(`/api/vaults/${encodeURIComponent(snapshot.vault.id)}`));
    } catch (actionError) { setError(actionError instanceof Error ? actionError.message : '维护操作失败。'); }
    finally { setBusy(''); }
  }

  if (!snapshot) return <div className="company-center-loading">{error || <><LoaderCircle className="spin" size={20} />加载公司资料库</>}</div>;
  const activeSources = snapshot.sources.filter((source) => source.status === 'connected' && (!projectId ? source.scope === 'company' : source.scope === 'company' || source.projectId === projectId));
  const pendingSources = maintenance?.sources.filter((source) => ['pending', 'drifted'].includes(source.status)) || [];
  const pendingOperations = maintenance?.recentOperations.filter((operation) => ['awaiting_review', 'conflict'].includes(operation.status)) || [];
  const maintenanceCount = pendingSources.length + pendingOperations.length + (maintenance?.issues.length || 0);
  const acceptedMemories = snapshot.memories.filter((memory) => memory.status === 'accepted');
  const memoryGroups = [
    { id: 'candidate', label: '待确认', items: snapshot.memories.filter((memory) => memory.status === 'candidate') },
    { id: 'accepted', label: '已验证', items: acceptedMemories },
    { id: 'superseded', label: '已替代', items: snapshot.memories.filter((memory) => memory.status === 'superseded') },
  ];
  const tabCounts = { content: visibleFiles.length, memory: snapshot.memories.length, maintenance: maintenanceCount };

  return <section className="knowledge-center">
    <div className="knowledge-metric-grid" aria-label="资料库状态">
      <article><span className="knowledge-metric-icon"><FileText size={17} /></span><span>文档</span><strong>{visibleFiles.length}</strong><small>{projectId ? '当前项目范围' : '公司资料'}</small></article>
      <article><span className="knowledge-metric-icon"><ShieldCheck size={17} /></span><span>有效记忆</span><strong>{acceptedMemories.length}</strong><small>{acceptedMemories.length ? '已完成验证' : '暂无已验证记忆'}</small></article>
      <article><span className="knowledge-metric-icon"><AlertTriangle size={17} /></span><span>待确认</span><strong>{snapshot.stats.pendingMemories}</strong><small>{snapshot.stats.pendingMemories ? '需要人工处理' : '当前无待处理'}</small></article>
      <article><span className="knowledge-metric-icon"><Link2 size={17} /></span><span>已连接来源</span><strong>{activeSources.length}</strong><small>{activeSources.length ? '只读来源可检索' : '尚未连接来源'}</small></article>
    </div>

    {error && <div className="company-inline-error">{error}</div>}

    <div className="knowledge-view-switch" role="tablist" aria-label="资料库视图">
      {([['content', '内容'], ['memory', '记忆'], ['maintenance', '维护']] as const).map(([id, label]) => <button role="tab" aria-selected={view === id} className={view === id ? 'is-active' : ''} key={id} onClick={() => setView(id)}><span>{label}</span><em>{tabCounts[id]}</em></button>)}
    </div>

    <div className="knowledge-context-toolbar">
      <label><span>知识范围</span><select value={projectId} onChange={(event) => void selectProject(event.target.value)}><option value="">公司资料</option>{projects.map((project) => <option value={project.id} key={project.id}>{project.title}</option>)}</select></label>
      {view !== 'maintenance' ? <div className="knowledge-query"><Search size={15} /><input aria-label="搜索公司资料库" value={query} onChange={(event) => { const value = event.target.value; setQuery(value); if (!value.trim()) { setResults([]); setSearchedQuery(''); } }} onKeyDown={(event) => { if (event.key === 'Enter') void search(); }} placeholder={projectId ? '搜索公司规则和当前项目' : '搜索公司资料'} /><button className="icon-btn" onClick={() => void search()} disabled={!query.trim() || busy === 'search'} title="搜索" aria-label="搜索资料库">{busy === 'search' ? <LoaderCircle className="spin" size={15} /> : <Search size={15} />}</button></div> : <div className="knowledge-maintenance-actions"><button className="icon-btn" onClick={() => void runMaintenanceAction('lint', `/api/vaults/${encodeURIComponent(snapshot.vault.id)}/lint`)} title="运行健康检查" aria-label="运行健康检查">{busy === 'lint' ? <LoaderCircle className="spin" size={15} /> : <ShieldCheck size={15} />}</button><button className="secondary-btn" onClick={() => void openMigration()}><Database size={14} />连接旧资料库</button></div>}
    </div>

    {view === 'maintenance' && showMigration && <section className="knowledge-migration"><div className="company-section-heading"><h2>可连接来源</h2><span>{projectId ? '连接到当前项目' : '连接到公司'}</span></div>{migration.length ? migration.map((entry) => <div key={entry.vaultId}><span><strong>{entry.name}</strong><small>{entry.path}</small></span><button className="icon-btn" onClick={() => void connectSource(entry)} disabled={Boolean(busy) || snapshot.sources.some((source) => source.vaultId === entry.vaultId && source.status === 'connected' && source.projectId === projectId)} title="只读连接" aria-label={'连接 ' + entry.name}>{busy === 'source-' + entry.vaultId ? <LoaderCircle className="spin" size={14} /> : <Link2 size={14} />}</button></div>) : <p>没有可连接的旧资料库。</p>}</section>}

    {view === 'content' ? <div className="knowledge-content-view company-knowledge-content">
      <aside>
        <header className="knowledge-directory-head"><span><strong>文档</strong><small>{projectId ? '当前项目范围' : '公司资料库'}</small></span><em>{visibleFiles.length}</em></header>
        {searchedQuery ? <CompanyKnowledgeSearchResults results={results} onOpen={openSearchResult} /> : <CompanyKnowledgeFileTree files={visibleFiles} selectedPath={preview?.vaultId === snapshot.vault.id ? preview.relativePath : ''} onOpen={(relativePath) => void openFile(relativePath)} />}
      </aside>
      <main>{preview ? <><header><div><strong>{preview.relativePath.split('/').pop()}</strong><small>{preview.sourceName ? `${preview.sourceName} · ${preview.relativePath}` : preview.relativePath}</small></div><span className="knowledge-readonly">只读</span></header><article className="knowledge-markdown"><RichMarkdown content={preview.body ?? preview.content} /></article></> : <div className="knowledge-preview-empty"><BookOpen size={24} /><span>{visibleFiles.length ? '正在读取文档' : '当前范围暂无 Markdown 文件'}</span></div>}</main>
    </div> : view === 'memory' ? <section className="knowledge-memory-view">
      {searchedQuery && <CompanyKnowledgeSearchResults results={results} onOpen={openSearchResult} />}
      <div className="knowledge-memory-create"><div><h2>{projectId ? '项目记忆与公司规则' : '公司记忆'}</h2><p>记录经过确认的事实、决定和长期规则。</p></div><button className="icon-btn" onClick={() => void load(projectId)} title="刷新记忆" aria-label="刷新记忆"><RefreshCw size={14} /></button><textarea rows={3} value={fact} onChange={(event) => setFact(event.target.value)} placeholder={projectId ? '记录当前项目的事实、决定或规则' : '记录公司事实、决定或规则'} /><button className="secondary-btn" onClick={() => void addMemory()} disabled={!fact.trim() || Boolean(busy)}>{busy === 'memory' ? <LoaderCircle className="spin" size={14} /> : <Plus size={14} />}保存记忆</button></div>
      {memoryGroups.map((group) => <section className="knowledge-memory-group" key={group.id}><div className="company-section-heading"><h2>{group.label}</h2><span>{group.items.length}</span></div>{group.items.length ? <div className="knowledge-memory-list">{group.items.map((memory) => <article key={memory.id}><span><em className={'is-' + memory.status}>{group.label}</em><small>{memory.scope === 'project' ? '当前项目' : '公司'} · {memory.authority === 'agent_proposed' ? 'Agent 提议' : memory.authority === 'project_verified' ? '项目验证' : '用户确认'}</small></span><p>{memory.fact}</p><footer><span>{memory.provenance[0]?.source || memory.origin} · {new Date(memory.updatedAt).toLocaleString()}</span>{memory.status === 'candidate' && <button onClick={() => void confirmMemory(memory.id)} disabled={Boolean(busy)}>{busy === 'confirm-' + memory.id ? <LoaderCircle className="spin" size={12} /> : <Check size={12} />}确认</button>}</footer></article>)}</div> : <p className="knowledge-empty-line">暂无{group.label}记忆。</p>}</section>)}
    </section> : <section className="knowledge-maintenance-view">
      <div className="knowledge-maintenance-status"><span><small>运行状态</small><strong>{snapshot.vault.status}</strong></span><span><small>管理方式</small><strong>{maintenance?.config.managementMode === 'read_only' ? '只读连接' : 'Frakio 管理'}</strong></span><span><small>自治档位</small><strong>{maintenance?.config.autonomy || '-'}</strong></span><span><small>最近索引</small><strong>{snapshot.vault.lastIndexedAt ? new Date(snapshot.vault.lastIndexedAt).toLocaleString() : '尚未索引'}</strong></span></div>

      <section className="knowledge-maintenance-section"><div className="company-section-heading"><h2>待确认事项</h2><span>{pendingSources.length + pendingOperations.length}</span></div>{pendingSources.map((source) => <div className="knowledge-source" key={source.id}><span><strong>{source.title}</strong><small>{source.status === 'drifted' ? '来源内容已变化' : '等待收录'}</small></span><button className="secondary-btn quiet" onClick={() => void runMaintenanceAction(source.id, `/api/vaults/${snapshot.vault.id}/sources/${source.id}/accept`)}>确认</button></div>)}{pendingOperations.map((operation) => <div className="knowledge-source" key={operation.id}><span><strong>{operation.summary}</strong><small>{operation.files.length} 个文件 · {operation.status === 'conflict' ? '外部冲突' : '等待发布'}</small></span>{operation.status !== 'conflict' && <button className="secondary-btn quiet" onClick={() => void runMaintenanceAction(operation.id, `/api/vaults/${snapshot.vault.id}/operations/${operation.id}/publish`)}>发布</button>}</div>)}{!pendingSources.length && !pendingOperations.length && <p className="knowledge-empty-line">没有待确认事项。</p>}</section>

      <div className="knowledge-maintenance-columns">
        <section><div className="company-section-heading"><h2>规则边界</h2><span>{(maintenance?.config.trustedRulePaths.length || 0) + (maintenance?.config.maintenanceRulePaths.length || 0)}</span></div><div className="knowledge-rule-list"><span><strong>资料库路径</strong><small>{snapshot.vault.path}</small></span>{maintenance?.config.trustedRulePaths.map((rule) => <span key={'trusted-' + rule}><strong>注入规则</strong><small>{rule}</small></span>)}{maintenance?.config.maintenanceRulePaths.map((rule) => <span key={'maintenance-' + rule}><strong>维护规则</strong><small>{rule}</small></span>)}</div></section>
        <section><div className="company-section-heading"><h2>只读来源</h2><span>{activeSources.length}</span></div>{activeSources.length ? activeSources.map((source) => <div className="knowledge-source" key={source.id}><span><strong>{migration.find((entry) => entry.vaultId === source.vaultId)?.name || source.vaultId}</strong><small>{source.scope === 'project' ? '项目来源' : '公司来源'}</small></span><button className="icon-btn" onClick={() => void disconnectSource(source.id)} disabled={Boolean(busy)} title="断开来源" aria-label="断开资料库来源"><Unlink size={13} /></button></div>) : <p className="knowledge-empty-line">尚未连接只读来源。</p>}</section>
      </div>

      <section className="knowledge-maintenance-section"><div className="company-section-heading"><h2>健康问题</h2><span>{maintenance?.issues.length || 0}</span></div>{maintenance?.issues.length ? maintenance.issues.map((issue) => <div className="knowledge-source" key={issue.id}><span><strong>{issue.message}</strong><small>{issue.relativePath || issue.code} · {issue.severity}</small></span></div>) : <p className="knowledge-empty-line">没有发现健康问题。</p>}</section>

      <section className="knowledge-maintenance-section"><div className="company-section-heading"><h2>最近活动</h2><span>{maintenance?.recentOperations.length || 0}</span></div><div className="knowledge-activity-timeline">{maintenance?.recentOperations.slice(0, 10).map((operation) => <article key={operation.id}><i /><span><strong>{operation.summary}</strong><small>{operation.files.length} 个文件 · {operation.status}</small></span><time>{new Date(operation.createdAt).toLocaleString()}</time>{operation.status === 'published' && !operation.rolledBackAt && <button className="secondary-btn quiet" onClick={() => void runMaintenanceAction(operation.id, `/api/vaults/${snapshot.vault.id}/operations/${operation.id}/rollback`)}>回滚</button>}</article>)}{!maintenance?.recentOperations.length && <p className="knowledge-empty-line">暂无维护活动。</p>}</div></section>
    </section>}
  </section>;
}

const discussionStatusLabels: Record<CompanyDiscussion['status'], string> = { open: '讨论中', escalated: '已升级', resolved: '已解决', closed: '已关闭' };
const discussionTypeLabels: Record<CompanyDiscussion['type'], string> = { discussion: '讨论', meeting: '会议', blocker: '阻塞', decision: '决策' };
const discussionAuthorityLabels: Record<CompanyDiscussion['decisionAuthority'], string> = { lead: '项目负责人', max: 'Max', user: '用户' };

function DiscussionCenter({ employees, initialId = '' }: { employees: Employee[]; initialId?: string }) {
  const [threads, setThreads] = useState<CompanyDiscussion[]>([]);
  const [detail, setDetail] = useState<DiscussionSnapshot | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [projects, setProjects] = useState<CompanyProject[]>([]);
  const [goals, setGoals] = useState<CompanyGoal[]>([]);
  const [filter, setFilter] = useState<'all' | 'open' | 'resolved'>('all');
  const [showCreate, setShowCreate] = useState(false);
  const [draft, setDraft] = useState({ title: '', summary: '', scope: 'company' as 'company' | 'project' | 'goal', scopeId: '', type: 'discussion' as CompanyDiscussion['type'] });
  const [message, setMessage] = useState('');
  const [messageKind, setMessageKind] = useState<DiscussionMessage['kind']>('comment');
  const [replyTo, setReplyTo] = useState<DiscussionMessage | null>(null);
  const [resolution, setResolution] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  async function load(preferredId = selectedId) {
    try {
      const [threadResult, projectResult, goalResult] = await Promise.all([
        companyRequest<{ discussions: CompanyDiscussion[] }>('/api/company/discussions'),
        companyRequest<{ projects: CompanyProject[] }>('/api/company/projects'),
        companyRequest<{ goals: CompanyGoal[] }>('/api/company/goals'),
      ]);
      setThreads(threadResult.discussions || []); setProjects(projectResult.projects || []); setGoals(goalResult.goals || []);
      const id = preferredId && threadResult.discussions.some((item) => item.id === preferredId) ? preferredId : '';
      setSelectedId(id);
      setDetail(id ? await companyRequest<DiscussionSnapshot>('/api/company/discussions/' + encodeURIComponent(id)) : null);
      setError('');
    } catch (loadError) { setError(loadError instanceof Error ? loadError.message : '讨论加载失败。'); }
  }

  useEffect(() => { void load(initialId); }, [initialId]);
  useEffect(() => {
    const source = new EventSource('/api/company/events/stream');
    const refresh = () => void load(selectedId);
    for (const event of ['company.discussion.opened', 'company.discussion.message_posted', 'company.discussion.blocker_posted', 'company.discussion.escalated', 'company.discussion.resolved']) source.addEventListener(event, refresh);
    return () => source.close();
  }, [selectedId]);

  async function selectThread(id: string) {
    setShowCreate(false); setSelectedId(id); setDetail(null); setReplyTo(null); setResolution('');
    try { setDetail(await companyRequest<DiscussionSnapshot>('/api/company/discussions/' + encodeURIComponent(id))); } catch (loadError) { setSelectedId(''); setError(loadError instanceof Error ? loadError.message : '讨论加载失败。'); }
  }

  async function createThread() {
    if (!draft.title.trim() || busy || (draft.scope !== 'company' && !draft.scopeId)) return;
    setBusy('create'); setError('');
    try {
      const created = await companyRequest<DiscussionSnapshot>('/api/company/discussions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...draft, idempotencyKey: 'discussion-ui-' + Date.now(), participantEmployeeIds: employees.filter((employee) => employee.employmentStatus === 'active').slice(0, 8).map((employee) => employee.id) }) });
      setShowCreate(false); setDraft({ title: '', summary: '', scope: 'company', scopeId: '', type: 'discussion' });
      await load(created.discussion.id);
    } catch (createError) { setError(createError instanceof Error ? createError.message : '讨论创建失败。'); }
    finally { setBusy(''); }
  }

  async function postMessage() {
    if (!detail || !message.trim() || busy) return;
    setBusy('message'); setError('');
    try {
      const next = await companyRequest<DiscussionSnapshot>(`/api/company/discussions/${encodeURIComponent(detail.discussion.id)}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idempotencyKey: 'discussion-message-ui-' + Date.now(), body: message, kind: messageKind, parentId: replyTo?.id || '' }) });
      setDetail(next); setMessage(''); setReplyTo(null); await load(next.discussion.id);
    } catch (postError) { setError(postError instanceof Error ? postError.message : '发言失败。'); }
    finally { setBusy(''); }
  }

  async function escalate() {
    if (!detail || busy) return;
    setBusy('escalate'); setError('');
    try {
      const next = await companyRequest<DiscussionSnapshot>(`/api/company/discussions/${encodeURIComponent(detail.discussion.id)}/escalate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idempotencyKey: 'discussion-escalate-ui-' + Date.now(), reason: resolution || '当前层级无法形成结论，请上一级裁决。' }) });
      setDetail(next); setResolution(''); await load(next.discussion.id);
    } catch (escalateError) { setError(escalateError instanceof Error ? escalateError.message : '升级失败。'); }
    finally { setBusy(''); }
  }

  async function resolve() {
    if (!detail || !resolution.trim() || busy) return;
    setBusy('resolve'); setError('');
    try {
      const next = await companyRequest<DiscussionSnapshot>(`/api/company/discussions/${encodeURIComponent(detail.discussion.id)}/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idempotencyKey: 'discussion-resolve-ui-' + Date.now(), resolution }) });
      setDetail(next); setResolution(''); await load(next.discussion.id);
    } catch (resolveError) { setError(resolveError instanceof Error ? resolveError.message : '保存结论失败。'); }
    finally { setBusy(''); }
  }

  const visible = threads.filter((item) => filter === 'all' || (filter === 'resolved' ? item.status === 'resolved' : !['resolved', 'closed'].includes(item.status)));
  const openCount = threads.filter((item) => !['resolved', 'closed'].includes(item.status)).length;
  const blockerCount = threads.filter((item) => item.type === 'blocker' && !['resolved', 'closed'].includes(item.status)).length;
  function closeDetail() { setSelectedId(''); setDetail(null); setMessage(''); setReplyTo(null); setResolution(''); }
  function changeFilter(nextFilter: typeof filter) {
    setFilter(nextFilter);
    const remainsVisible = threads.some((item) => item.id === selectedId && (nextFilter === 'all' || (nextFilter === 'resolved' ? item.status === 'resolved' : !['resolved', 'closed'].includes(item.status))));
    if (selectedId && !remainsVisible) closeDetail();
  }
  function openCreate() { closeDetail(); setShowCreate(true); }

  return <section className="discussion-center">
    <div className="goal-summary-strip discussion-summary"><div><MessageCircle size={16} /><span>开放讨论</span><strong>{openCount}</strong></div><div><AlertTriangle size={16} /><span>阻塞</span><strong>{blockerCount}</strong></div><div><Check size={16} /><span>已解决</span><strong>{threads.filter((item) => item.status === 'resolved').length}</strong></div></div>
    {error && <div className="company-inline-error">{error}</div>}
    <section className="discussion-directory">
      <div className="company-section-heading goal-toolbar"><h2>讨论与会议</h2><span className="goal-toolbar-actions"><select aria-label="筛选讨论" value={filter} onChange={(event) => changeFilter(event.target.value as typeof filter)}><option value="all">全部</option><option value="open">处理中</option><option value="resolved">已解决</option></select><button className="icon-btn" onClick={openCreate} title="新建讨论" aria-label="新建讨论"><Plus size={15} /></button><button className="icon-btn" onClick={() => void load(selectedId)} title="刷新讨论" aria-label="刷新讨论"><RefreshCw size={15} /></button></span></div>
      <div className="discussion-list">{visible.length ? visible.map((item) => <button className={'discussion-list-item ' + (selectedId === item.id ? 'is-selected' : '')} key={item.id} onClick={() => void selectThread(item.id)}><span><em className={'discussion-type is-' + item.type}>{discussionTypeLabels[item.type]}</em><strong>{item.title}</strong><i className={'project-status is-' + item.status}>{discussionStatusLabels[item.status]}</i></span><small>{item.scope === 'project' ? projects.find((project) => project.id === item.projectId)?.title || '项目' : item.scope === 'goal' ? goals.find((goal) => goal.id === item.goalId)?.title || '目标' : '全公司'} · 裁决：{discussionAuthorityLabels[item.decisionAuthority]}</small><span>{item.messageCount || 0} 条发言<time>{new Date(item.updatedAt).toLocaleString()}</time></span></button>) : <div className="goal-empty"><MessageCircle size={22} /><span>暂无讨论</span></div>}</div>
    </section>

    <CompanyDetailModal open={showCreate} title="新建讨论" subtitle="发起一场可追踪的公司讨论" size="wide" onClose={() => setShowCreate(false)}>
      <div className="discussion-create-panel company-modal-form"><label><span>主题</span><input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder="需要团队讨论的问题" /></label><label><span>形式</span><select value={draft.type} onChange={(event) => setDraft({ ...draft, type: event.target.value as CompanyDiscussion['type'] })}><option value="discussion">讨论</option><option value="meeting">会议</option><option value="blocker">阻塞</option><option value="decision">决策</option></select></label><label><span>范围</span><select value={draft.scope} onChange={(event) => setDraft({ ...draft, scope: event.target.value as typeof draft.scope, scopeId: '' })}><option value="company">全公司</option><option value="project">项目</option><option value="goal">目标</option></select></label>{draft.scope !== 'company' && <label><span>{draft.scope === 'project' ? '项目' : '目标'}</span><select value={draft.scopeId} onChange={(event) => setDraft({ ...draft, scopeId: event.target.value })}><option value="">请选择</option>{(draft.scope === 'project' ? projects : goals).map((item) => <option value={item.id} key={item.id}>{item.title}</option>)}</select></label>}<label className="span-two"><span>背景</span><textarea rows={3} value={draft.summary} onChange={(event) => setDraft({ ...draft, summary: event.target.value })} /></label><button className="secondary-btn" onClick={() => void createThread()} disabled={!draft.title.trim() || (draft.scope !== 'company' && !draft.scopeId) || Boolean(busy)}>{busy === 'create' ? <LoaderCircle className="spin" size={14} /> : <MessageCircle size={14} />}发起</button></div>
    </CompanyDetailModal>

    <CompanyDetailModal open={Boolean(detail)} title="讨论详情" subtitle={detail ? detail.discussion.title + ' · ' + discussionStatusLabels[detail.discussion.status] : ''} size="wide" onClose={closeDetail}>
      {detail && <section className="discussion-detail"><header className="discussion-detail-head"><div><span><em className={'discussion-type is-' + detail.discussion.type}>{discussionTypeLabels[detail.discussion.type]}</em><i className={'project-status is-' + detail.discussion.status}>{discussionStatusLabels[detail.discussion.status]}</i></span><h2>{detail.discussion.title}</h2><small>{detail.discussion.summary || '暂无背景说明'}</small></div><aside><strong>{discussionAuthorityLabels[detail.discussion.decisionAuthority]}</strong><small>当前裁决人</small>{detail.discussion.type === 'meeting' && <em>{detail.discussion.currentRound}/{detail.discussion.maxRounds} 轮</em>}</aside></header>
        <div className="discussion-participants"><Users size={14} />{detail.participants.map((participant) => <span key={participant.id}>{participant.employee?.name || (participant.actorType === 'user' ? '用户' : participant.actorId)}{participant.role === 'decision_owner' ? ' · 裁决' : ''}</span>)}</div>
        <div className="discussion-messages">{detail.messages.length ? detail.messages.map((item) => <article className={'discussion-message is-' + item.kind} key={item.id}><div className="discussion-author">{item.employee ? <EmployeeAvatar employee={item.employee} size="sm" /> : <span className="discussion-user-avatar">用</span>}<span><strong>{item.employee?.name || '用户'}</strong><small>{item.kind === 'proposal' ? '方案' : item.kind === 'question' ? '问题' : item.kind === 'blocker' ? '阻塞' : item.kind === 'decision' ? '结论' : item.kind === 'status' ? '状态' : '评论'}{item.round ? ` · 第 ${item.round} 轮` : ''}</small></span><time>{new Date(item.createdAt).toLocaleString()}</time></div>{item.parentId && <small className="discussion-reply-reference">回复上一条发言</small>}<p>{item.body}</p>{!['resolved', 'closed'].includes(detail.discussion.status) && <button className="icon-btn" title="回复" aria-label={'回复 ' + (item.employee?.name || '用户')} onClick={() => setReplyTo(item)}><Reply size={13} /></button>}</article>) : <div className="goal-empty"><MessageCircle size={20} /><span>等待第一条发言</span></div>}</div>
        {!['resolved', 'closed'].includes(detail.discussion.status) && <div className="discussion-composer">{replyTo && <div className="discussion-replying"><Reply size={12} />回复 {replyTo.employee?.name || '用户'}<button onClick={() => setReplyTo(null)} aria-label="取消回复"><X size={12} /></button></div>}<textarea value={message} onChange={(event) => setMessage(event.target.value)} rows={3} placeholder="参与讨论" /><div><select aria-label="发言类型" value={messageKind} onChange={(event) => setMessageKind(event.target.value as DiscussionMessage['kind'])}><option value="comment">评论</option><option value="question">问题</option><option value="proposal">方案</option><option value="blocker">阻塞</option></select><button className="icon-btn" onClick={() => void postMessage()} disabled={!message.trim() || Boolean(busy)} title="发送发言" aria-label="发送发言">{busy === 'message' ? <LoaderCircle className="spin" size={14} /> : <Send size={14} />}</button></div></div>}
        {!['resolved', 'closed'].includes(detail.discussion.status) && <div className="discussion-decision"><label><span>结论或升级原因</span><textarea rows={2} value={resolution} onChange={(event) => setResolution(event.target.value)} /></label><div>{detail.discussion.decisionAuthority !== 'user' && <button onClick={() => void escalate()} disabled={Boolean(busy)}><ArrowUpRight size={14} />升级给{detail.discussion.decisionAuthority === 'lead' ? ' Max' : '用户'}</button>}<button onClick={() => void resolve()} disabled={!resolution.trim() || Boolean(busy)}><Check size={14} />形成结论</button></div></div>}
        {detail.discussion.resolution && <div className="discussion-resolution"><CircleCheckBig size={16} /><span><strong>最终结论</strong><p>{detail.discussion.resolution}</p></span></div>}</section>}
    </CompanyDetailModal>
  </section>;
}

type GoalDetailPayload = { goal: CompanyGoal; revisions: GoalRevision[]; events: CompanyEvent[]; idempotentReplay?: boolean };
type GoalEditorDraft = {
  title: string;
  description: string;
  desiredOutcome: string;
  priority: CompanyGoal['priority'];
  dueAt: string;
  ownerEmployeeId: string;
  metrics: GoalMetric[];
};

const goalStatusLabels: Record<GoalStatus, string> = {
  draft: '草稿',
  pending_confirmation: '待确认',
  active: '进行中',
  at_risk: '有风险',
  paused: '已暂停',
  achieved: '已达成',
  cancelled: '已取消',
};

const goalEventLabels: Record<string, string> = {
  'company.goal.draft.created': '目标草稿已创建',
  'company.goal.updated': '目标内容已更新',
  'company.goal.confirmed': '目标已确认',
  'company.goal.paused': '目标已暂停',
  'company.goal.resumed': '目标已恢复',
  'company.goal.risk_marked': '目标被标记为有风险',
  'company.goal.risk_cleared': '目标风险已解除',
  'company.goal.cancelled': '目标已取消',
  'company.goal.achieved': '目标已达成',
};

function emptyGoalDraft(): GoalEditorDraft {
  return { title: '', description: '', desiredOutcome: '', priority: 'normal', dueAt: '', ownerEmployeeId: '', metrics: [] };
}

function dateInput(value: string | null) {
  return value ? new Date(value).toISOString().slice(0, 10) : '';
}

function draftFromGoal(goal: CompanyGoal): GoalEditorDraft {
  return {
    title: goal.title,
    description: goal.description,
    desiredOutcome: goal.desiredOutcome,
    priority: goal.priority,
    dueAt: dateInput(goal.dueAt),
    ownerEmployeeId: goal.ownerEmployeeId,
    metrics: goal.metrics.map((metric) => ({ ...metric })),
  };
}

function writeRequest(method: string, body: Record<string, unknown>): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function GoalCenter({ employees, initialId = '' }: { employees: Employee[]; initialId?: string }) {
  const [goals, setGoals] = useState<CompanyGoal[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<GoalDetailPayload | null>(null);
  const [draft, setDraft] = useState<GoalEditorDraft>(emptyGoalDraft());
  const [createDraft, setCreateDraft] = useState<GoalEditorDraft>(emptyGoalDraft());
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState<GoalStatus | 'all'>('all');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const filterEffectRef = useRef(false);

  async function loadGoals(preferredId = selectedId) {
    setLoading(true);
    setError('');
    try {
      const query = filter === 'all' ? '' : '?status=' + encodeURIComponent(filter);
      const result = await companyRequest<{ goals: CompanyGoal[] }>('/api/company/goals' + query);
      setGoals(result.goals || []);
      const nextId = preferredId && result.goals.some((goal) => goal.id === preferredId) ? preferredId : '';
      setSelectedId(nextId);
      if (!nextId) { setDetail(null); setDraft(emptyGoalDraft()); }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '目标加载失败。');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void loadGoals(initialId); }, [initialId]);
  useEffect(() => { if (!filterEffectRef.current) { filterEffectRef.current = true; return; } void loadGoals(selectedId); }, [filter]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    void companyRequest<GoalDetailPayload>('/api/company/goals/' + encodeURIComponent(selectedId))
      .then((result) => {
        if (cancelled) return;
        setDetail(result);
        setDraft(draftFromGoal(result.goal));
      })
      .catch((loadError) => { if (!cancelled) { setSelectedId(''); setDetail(null); setError(loadError instanceof Error ? loadError.message : '目标详情加载失败。'); } });
    return () => { cancelled = true; };
  }, [selectedId]);

  function acceptDetail(result: GoalDetailPayload) {
    setDetail(result);
    setDraft(draftFromGoal(result.goal));
    setSelectedId(result.goal.id);
    setGoals((current) => [result.goal, ...current.filter((goal) => goal.id !== result.goal.id)]);
  }

  async function createGoal(event: React.FormEvent) {
    event.preventDefault();
    setBusy('create');
    setError('');
    try {
      const result = await companyRequest<GoalDetailPayload>('/api/company/goals', writeRequest('POST', {
        ...createDraft,
        dueAt: createDraft.dueAt || null,
        idempotencyKey: 'goal-ui-create-' + Date.now(),
      }));
      acceptDetail(result);
      setCreateDraft(emptyGoalDraft());
      setCreating(false);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : '目标创建失败。');
    } finally {
      setBusy('');
    }
  }

  async function saveGoal() {
    if (!detail || busy) return;
    setBusy('save');
    setError('');
    try {
      const result = await companyRequest<GoalDetailPayload>('/api/company/goals/' + encodeURIComponent(detail.goal.id), writeRequest('PATCH', {
        ...draft,
        dueAt: draft.dueAt || null,
        expectedRevision: detail.goal.revision,
        reason: 'goal_center_edit',
        idempotencyKey: 'goal-ui-save-' + detail.goal.id + '-' + Date.now(),
      }));
      acceptDetail(result);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '目标保存失败。');
    } finally {
      setBusy('');
    }
  }

  async function runAction(action: string) {
    if (!detail || busy) return;
    if (action === 'cancel' && !window.confirm('取消后不能恢复这个目标。确认取消？')) return;
    setBusy(action);
    setError('');
    try {
      const result = await companyRequest<GoalDetailPayload>(`/api/company/goals/${encodeURIComponent(detail.goal.id)}/${action}`, writeRequest('POST', {
        expectedRevision: detail.goal.revision,
        idempotencyKey: `goal-ui-${action}-${detail.goal.id}-${Date.now()}`,
      }));
      acceptDetail(result);
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : '目标状态更新失败。');
    } finally {
      setBusy('');
    }
  }

  const terminal = detail ? ['achieved', 'cancelled'].includes(detail.goal.status) : false;
  const activeCount = goals.filter((goal) => ['active', 'at_risk'].includes(goal.status)).length;
  const riskCount = goals.filter((goal) => goal.status === 'at_risk').length;
  function closeDetail() { setSelectedId(''); setDetail(null); setDraft(emptyGoalDraft()); }
  function openCreate() { closeDetail(); setCreating(true); }

  return <div className="goal-center">
    <div className="goal-summary-strip">
      <div><Target size={16} /><span>当前列表</span><strong>{goals.length}</strong></div>
      <div><Play size={16} /><span>进行中</span><strong>{activeCount}</strong></div>
      <div><AlertTriangle size={16} /><span>有风险</span><strong>{riskCount}</strong></div>
    </div>

    {error && <div className="company-inline-error">{error}</div>}

    <section className="goal-directory">
        <div className="company-section-heading goal-toolbar">
          <h2>目标</h2>
          <span className="goal-toolbar-actions">
            <select aria-label="筛选目标状态" value={filter} onChange={(event) => setFilter(event.target.value as GoalStatus | 'all')}>
              <option value="all">全部状态</option>
              {Object.entries(goalStatusLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
            </select>
            <button className="icon-btn" onClick={() => void loadGoals(selectedId)} title="刷新目标" aria-label="刷新目标"><RefreshCw size={15} /></button>
            <button className="icon-btn" onClick={openCreate} title="新建目标" aria-label="新建目标"><Plus size={16} /></button>
          </span>
        </div>

        <div className="goal-list">
          {loading && !goals.length ? <div className="goal-empty"><LoaderCircle className="spin" size={18} />加载目标</div> : goals.length ? goals.map((goal) => <button className={'goal-list-item ' + (goal.id === selectedId ? 'is-selected' : '')} onClick={() => { setCreating(false); setSelectedId(goal.id); }} key={goal.id}>
            <span className="goal-list-top"><strong>{goal.title}</strong><i className={'goal-status is-' + goal.status}>{goalStatusLabels[goal.status]}</i></span>
            <span className="goal-list-meta"><span>{goal.priority === 'critical' ? '紧急' : goal.priority === 'high' ? '高优先级' : goal.priority === 'low' ? '低优先级' : '普通'}</span><span>{goal.dueAt ? new Date(goal.dueAt).toLocaleDateString() : '无截止时间'}</span></span>
            <span className="goal-progress"><i style={{ width: Math.max(0, Math.min(100, goal.progress)) + '%' }} /><em>{goal.progress}%</em></span>
          </button>) : <div className="goal-empty"><Target size={22} /><span>暂无目标</span></div>}
        </div>
    </section>

    <CompanyDetailModal open={creating} title="新建目标" subtitle="创建新的公司目标草稿" onClose={() => setCreating(false)}>
      <form className="goal-create-panel company-modal-form" onSubmit={(event) => void createGoal(event)}>
        <GoalFields value={createDraft} onChange={setCreateDraft} employees={employees} compact />
        <button className="secondary-btn goal-primary-action" type="submit" disabled={busy === 'create' || !createDraft.title.trim()}>{busy === 'create' ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />}创建草稿</button>
      </form>
    </CompanyDetailModal>

    <CompanyDetailModal open={Boolean(detail)} title="目标详情" subtitle={detail ? detail.goal.title + ' · ' + goalStatusLabels[detail.goal.status] : ''} onClose={closeDetail}>
      {detail && <section className="goal-detail">
          <header className="goal-detail-head">
            <div><span className={'goal-status is-' + detail.goal.status}>{goalStatusLabels[detail.goal.status]}</span><h2>{detail.goal.title}</h2><small>修订 {detail.goal.revision} · {detail.goal.source === 'iris' ? 'Iris 整理' : '手工创建'}</small></div>
            <div className="goal-progress-ring" style={{ '--goal-progress': detail.goal.progress } as React.CSSProperties}><strong>{detail.goal.progress}%</strong></div>
          </header>

          <GoalFields value={draft} onChange={setDraft} employees={employees} disabled={terminal} />

          {!terminal && <div className="goal-save-row"><span>{detail.goal.metricProgress !== null ? '主进度来自结果指标' : detail.goal.projectProgress !== null ? '主进度来自关联项目' : '尚无进度来源'}</span><button className="secondary-btn" onClick={() => void saveGoal()} disabled={Boolean(busy)}>{busy === 'save' ? <LoaderCircle className="spin" size={15} /> : <Save size={15} />}{busy === 'save' ? '保存中' : '保存目标'}</button></div>}

          <GoalActions goal={detail.goal} busy={busy} onAction={runAction} />

          <section className="goal-history">
            <div className="company-section-heading"><h2>目标动态</h2><span>{detail.events.length}</span></div>
            <div>{detail.events.slice().reverse().map((event) => <article key={event.id}><i /><span><strong>{goalEventLabels[event.type] || event.type}</strong><small>{new Date(event.createdAt).toLocaleString()}</small></span></article>)}</div>
          </section>
      </section>}
    </CompanyDetailModal>
  </div>;
}

function GoalFields({ value, onChange, employees, disabled = false, compact = false }: { value: GoalEditorDraft; onChange: (value: GoalEditorDraft) => void; employees: Employee[]; disabled?: boolean; compact?: boolean }) {
  function updateMetric(index: number, patch: Partial<GoalMetric>) {
    onChange({ ...value, metrics: value.metrics.map((metric, metricIndex) => metricIndex === index ? { ...metric, ...patch } : metric) });
  }

  function addMetric() {
    onChange({ ...value, metrics: [...value.metrics, { id: '', name: '', current: 0, target: 1, unit: '', weight: 1 }] });
  }

  return <div className={'goal-fields ' + (compact ? 'is-compact' : '')}>
    <label className="span-two"><span>标题</span><input value={value.title} onChange={(event) => onChange({ ...value, title: event.target.value })} disabled={disabled} maxLength={180} /></label>
    <label className="span-two"><span>说明</span><textarea value={value.description} onChange={(event) => onChange({ ...value, description: event.target.value })} disabled={disabled} rows={compact ? 2 : 3} /></label>
    <label className="span-two"><span>期望结果</span><textarea value={value.desiredOutcome} onChange={(event) => onChange({ ...value, desiredOutcome: event.target.value })} disabled={disabled} rows={compact ? 2 : 3} /></label>
    <label><span>优先级</span><select value={value.priority} onChange={(event) => onChange({ ...value, priority: event.target.value as CompanyGoal['priority'] })} disabled={disabled}><option value="low">低</option><option value="normal">普通</option><option value="high">高</option><option value="critical">紧急</option></select></label>
    <label><span>截止时间</span><input type="date" value={value.dueAt} onChange={(event) => onChange({ ...value, dueAt: event.target.value })} disabled={disabled} /></label>
    <label className="span-two"><span>负责人</span><select value={value.ownerEmployeeId} onChange={(event) => onChange({ ...value, ownerEmployeeId: event.target.value })} disabled={disabled}><option value="">暂不指定</option>{employees.filter((employee) => employee.employmentStatus === 'active').map((employee) => <option value={employee.id} key={employee.id}>{employee.name} · {employee.role || '未定义岗位'}</option>)}</select></label>
    <div className="goal-metrics-editor span-two">
      <div><strong>结果指标</strong>{!disabled && <button type="button" className="icon-btn" onClick={addMetric} title="增加指标" aria-label="增加指标"><Plus size={14} /></button>}</div>
      {value.metrics.map((metric, index) => <div className="goal-metric-row" key={metric.id || 'new-' + index}>
        <input aria-label="指标名称" placeholder="指标名称" value={metric.name} onChange={(event) => updateMetric(index, { name: event.target.value })} disabled={disabled} />
        <input aria-label="当前值" type="number" min="0" step="any" value={metric.current} onChange={(event) => updateMetric(index, { current: Number(event.target.value) })} disabled={disabled} />
        <span>/</span>
        <input aria-label="目标值" type="number" min="0.01" step="any" value={metric.target} onChange={(event) => updateMetric(index, { target: Number(event.target.value) })} disabled={disabled} />
        <input aria-label="单位" placeholder="单位" value={metric.unit} onChange={(event) => updateMetric(index, { unit: event.target.value })} disabled={disabled} />
        <input aria-label="权重" title="权重" type="number" min="0.01" step="any" value={metric.weight} onChange={(event) => updateMetric(index, { weight: Number(event.target.value) })} disabled={disabled} />
        {!disabled && <button type="button" className="icon-btn" onClick={() => onChange({ ...value, metrics: value.metrics.filter((_, metricIndex) => metricIndex !== index) })} title="删除指标" aria-label="删除指标"><Trash2 size={14} /></button>}
      </div>)}
      {!value.metrics.length && <p>未设置指标时，进度将由关联项目计算。</p>}
    </div>
  </div>;
}

function GoalActions({ goal, busy, onAction }: { goal: CompanyGoal; busy: string; onAction: (action: string) => Promise<void> }) {
  const actions: Array<{ id: string; label: string; icon: React.ReactNode; danger?: boolean }> = [];
  if (['draft', 'pending_confirmation'].includes(goal.status)) actions.push({ id: 'confirm', label: '确认目标', icon: <Check size={15} /> });
  if (goal.status === 'active') actions.push({ id: 'risk', label: '标记风险', icon: <Flag size={15} /> });
  if (goal.status === 'at_risk') actions.push({ id: 'clear-risk', label: '解除风险', icon: <Check size={15} /> });
  if (['active', 'at_risk'].includes(goal.status)) actions.push({ id: 'pause', label: '暂停', icon: <Pause size={15} /> }, { id: 'achieve', label: '标记达成', icon: <CircleCheckBig size={15} /> });
  if (goal.status === 'paused') actions.push({ id: 'resume', label: '恢复', icon: <Play size={15} /> });
  if (!['achieved', 'cancelled'].includes(goal.status)) actions.push({ id: 'cancel', label: '取消目标', icon: <X size={15} />, danger: true });
  if (!actions.length) return null;
  return <div className="goal-actions">{actions.map((action) => <button className={action.danger ? 'is-danger' : ''} disabled={Boolean(busy)} onClick={() => void onAction(action.id)} key={action.id}>{busy === action.id ? <LoaderCircle className="spin" size={15} /> : action.icon}{action.label}</button>)}</div>;
}

type ProjectRuntimeTask = {
  id: string;
  title: string;
  description?: string;
  assigneeAgentId?: string | null;
  status: string;
  activity?: { displayName?: string; target?: string; changedAt?: string };
  metadata?: { deliveryPath?: string; lastFailure?: string };
  updatedAt?: string;
};
type ProjectArtifact = { id: string; taskId?: string | null; path: string; status: string; publishedAt?: string | null; createdAt?: string };
type ProjectDetailPayload = ProjectSnapshot & {
  idempotentReplay?: boolean;
  workflow?: { id: string; status: string; coordinatorAgentId?: string } | null;
  tasks?: ProjectRuntimeTask[];
  artifacts?: ProjectArtifact[];
};
type ProjectInspector = { kind: 'task'; id: string } | { kind: 'artifact'; id: string };
type ProjectTaskSessionDetail = {
  task: ProjectRuntimeTask & { runtimeId?: string; metadata?: Record<string, unknown> };
  parents?: string[];
  children?: string[];
  runs?: Array<{ id: string; runtimeId?: string; status: string; presentation?: { content?: string; activityGroups?: unknown[]; approval?: { id?: string; title?: string; command?: string; tool?: string }; clarification?: { question?: string } } | null }>;
  events?: Array<{ id: string; type: string; title?: string; detail?: string; payload?: { title?: string; detail?: string }; createdAt: string }>;
  runtimeEvents?: Array<{ id: string; type: string; title?: string; detail?: string; payload?: { title?: string; detail?: string }; createdAt: string }>;
  artifacts?: ProjectArtifact[];
};
type ProjectEditorDraft = {
  title: string;
  description: string;
  desiredOutcome: string;
  leadEmployeeId: string;
};

const projectStatusLabels: Record<ProjectStatus, string> = {
  draft: '草稿',
  proposal: '提案',
  pending_confirmation: '待批准',
  starting: '正在启动',
  running: '执行中',
  blocked: '已阻塞',
  lead_review: '负责人验收',
  max_review: 'Max 审核',
  publishing: '正在归档',
  failed: '执行失败',
  planning: '筹备中',
  active: '执行中',
  at_risk: '有风险',
  paused: '已暂停',
  in_review: '待验收',
  completed: '已完成',
  cancelled: '已取消',
  archived: '已归档',
};

const projectEventLabels: Record<string, string> = {
  'company.project.proposed': '项目提案已创建',
  'company.project.updated': '项目内容已更新',
  'company.project.submitted': '项目已提交审批',
  'company.project.confirmed': '项目已批准',
  'company.project.started': '项目已启动',
  'company.project.runtime_prepared': '项目工作区已就绪',
  'company.project.launch_failed': '项目启动失败',
  'company.project.launch_retry_requested': '已重新启动项目规划',
  'company.project.lead_assigned': 'Max 已分配项目负责人',
  'company.project.workflow_published': '执行计划已发布',
  'company.project.blocked': '项目执行被阻塞',
  'company.project.unblocked': '项目阻塞已解除',
  'company.project.lead_review_requested': '已进入负责人验收',
  'company.project.max_review_requested': '已进入 Max 审核',
  'company.project.revision_requested': '审核已退回修改',
  'company.project.publishing_started': '项目资料正在归档',
  'company.project.failed': '项目执行失败',
  'company.project.paused': '项目已暂停',
  'company.project.resumed': '项目已恢复',
  'company.project.risk_marked': '项目被标记为有风险',
  'company.project.risk_cleared': '项目风险已解除',
  'company.project.review_requested': '项目已提交验收',
  'company.project.completed': '项目已完成',
  'company.project.cancelled': '项目已取消',
  'company.project.archived': '项目已归档',
  'company.project.goal_linked': '已关联公司目标',
  'company.project.member_assigned': '项目成员已加入',
  'company.project.member_removed': '项目成员已移除',
  'company.project.change_requested': '项目变更已提交',
  'company.project.change_approved': '项目变更已批准',
  'company.project.change_rejected': '项目变更已驳回',
};

function emptyProjectDraft(): ProjectEditorDraft {
  return { title: '', description: '', desiredOutcome: '', leadEmployeeId: '' };
}

function draftFromProject(project: CompanyProject): ProjectEditorDraft {
  return {
    title: project.title,
    description: project.description,
    desiredOutcome: project.desiredOutcome,
    leadEmployeeId: project.leadEmployeeId,
  };
}

function ProjectCenter({ employees, initialId = '' }: { employees: Employee[]; initialId?: string }) {
  const [projects, setProjects] = useState<CompanyProject[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<ProjectDetailPayload | null>(null);
  const [draft, setDraft] = useState<ProjectEditorDraft>(emptyProjectDraft());
  const [createDraft, setCreateDraft] = useState<ProjectEditorDraft>(emptyProjectDraft());
  const [creating, setCreating] = useState(false);
  const [inspector, setInspector] = useState<ProjectInspector | null>(null);
  const [inspectorClosing, setInspectorClosing] = useState(false);
  const [filter, setFilter] = useState<ProjectStatus | 'all'>('all');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const filterEffectRef = useRef(false);
  const createInFlightRef = useRef(false);
  const createIdempotencyKeyRef = useRef(crypto.randomUUID());
  const inspectorCloseTimerRef = useRef<number | null>(null);

  function clearInspectorCloseTimer() {
    if (inspectorCloseTimerRef.current !== null) window.clearTimeout(inspectorCloseTimerRef.current);
    inspectorCloseTimerRef.current = null;
  }

  useEffect(() => () => clearInspectorCloseTimer(), []);

  async function loadProjects(preferredId = selectedId) {
    setLoading(true);
    setError('');
    try {
      const query = filter === 'all' ? '' : '?status=' + encodeURIComponent(filter);
      const result = await companyRequest<{ projects: CompanyProject[] }>('/api/company/projects' + query);
      setProjects(result.projects || []);
      const nextId = preferredId && result.projects.some((project) => project.id === preferredId) ? preferredId : '';
      setSelectedId(nextId);
      if (!nextId) { setDetail(null); setDraft(emptyProjectDraft()); setInspector(null); }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '项目加载失败。');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void loadProjects(initialId); }, [initialId]);
  useEffect(() => { if (!filterEffectRef.current) { filterEffectRef.current = true; return; } void loadProjects(selectedId); }, [filter]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    void companyRequest<ProjectDetailPayload>('/api/company/projects/' + encodeURIComponent(selectedId))
      .then((result) => {
        if (cancelled) return;
        setDetail(result);
        setDraft(draftFromProject(result.project));
      })
      .catch((loadError) => { if (!cancelled) { setSelectedId(''); setDetail(null); setError(loadError instanceof Error ? loadError.message : '项目详情加载失败。'); } });
    return () => { cancelled = true; };
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    const interval = window.setInterval(() => {
      void companyRequest<ProjectDetailPayload>('/api/company/projects/' + encodeURIComponent(selectedId)).then((result) => {
        setDetail(result);
        setProjects((current) => current.map((project) => project.id === result.project.id ? result.project : project));
      }).catch(() => {});
    }, 2500);
    return () => window.clearInterval(interval);
  }, [selectedId]);

  function acceptDetail(result: ProjectDetailPayload) {
    setDetail(result);
    setDraft(draftFromProject(result.project));
    setSelectedId(result.project.id);
    setProjects((current) => [result.project, ...current.filter((project) => project.id !== result.project.id)]);
  }

  async function createProject(event: React.FormEvent) {
    event.preventDefault();
    if (createInFlightRef.current) return;
    createInFlightRef.current = true;
    setBusy('create');
    setError('');
    try {
      const result = await companyRequest<ProjectDetailPayload>('/api/company/projects/start', writeRequest('POST', {
        ...createDraft,
        assignmentMode: createDraft.leadEmployeeId ? 'manual' : 'auto',
        idempotencyKey: 'project-ui-start-' + createIdempotencyKeyRef.current,
      }));
      acceptDetail(result);
      setCreateDraft(emptyProjectDraft());
      createIdempotencyKeyRef.current = crypto.randomUUID();
      setCreating(false);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : '项目创建并启动失败。');
    } finally {
      createInFlightRef.current = false;
      setBusy('');
    }
  }

  async function saveProject() {
    if (!detail || busy) return;
    setBusy('save');
    setError('');
    try {
      const result = await companyRequest<ProjectDetailPayload>('/api/company/projects/' + encodeURIComponent(detail.project.id), writeRequest('PATCH', {
        ...draft,
        assignmentMode: draft.leadEmployeeId ? 'manual' : 'auto',
        expectedRevision: detail.project.revision,
        idempotencyKey: 'project-ui-save-' + detail.project.id + '-' + Date.now(),
        reason: 'project_center_edit',
      }));
      acceptDetail(result);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '项目保存失败。');
    } finally {
      setBusy('');
    }
  }

  async function runAction(action: string, allowOverCapacity = false) {
    if (!detail || busy) return;
    if (action === 'cancel' && !window.confirm('取消后项目不能继续执行。确认取消？')) return;
    setBusy(action);
    setError('');
    try {
      const result = await companyRequest<ProjectDetailPayload>(`/api/company/projects/${encodeURIComponent(detail.project.id)}/${action}`, writeRequest('POST', {
        expectedRevision: detail.project.revision,
        allowOverCapacity,
        idempotencyKey: `project-ui-${action}-${detail.project.id}-${Date.now()}`,
      }));
      acceptDetail(result);
    } catch (actionError) {
      const message = actionError instanceof Error ? actionError.message : '项目状态更新失败。';
      if (action === 'confirm' && !allowOverCapacity && message.includes('容量不足') && window.confirm(message + '\n\n仍然批准这个项目？')) {
        setBusy('');
        await runAction(action, true);
        return;
      }
      setError(message);
    } finally {
      setBusy('');
    }
  }

  async function retryTask(taskId: string) {
    if (!detail || !detail.workflow?.id || busy) return;
    setBusy('retry-task');
    setError('');
    try {
      await companyRequest(`/api/workflows/${encodeURIComponent(detail.workflow.id)}/tasks/${encodeURIComponent(taskId)}/retry`, writeRequest('POST', {
        idempotencyKey: `project-ui-task-retry-${taskId}-${Date.now()}`,
        reason: '项目负责人已修复运行配置，重新执行失败任务',
      }));
      const result = await companyRequest<ProjectDetailPayload>('/api/company/projects/' + encodeURIComponent(detail.project.id));
      acceptDetail(result);
    } catch (retryError) {
      setError(retryError instanceof Error ? retryError.message : '任务重试失败。');
    } finally {
      setBusy('');
    }
  }

  const activeCount = projects.filter((project) => ['starting', 'running', 'blocked', 'lead_review', 'max_review', 'publishing', 'planning', 'active', 'at_risk', 'in_review'].includes(project.status)).length;
  const riskCount = projects.filter((project) => ['blocked', 'failed', 'at_risk'].includes(project.status)).length;
  const canDirectEdit = detail ? detail.project.lifecycleVersion >= 2 && ['draft', 'pending_confirmation'].includes(detail.project.status) : false;
  function closeDetail() {
    clearInspectorCloseTimer();
    setInspectorClosing(false);
    setInspector(null);
    setSelectedId('');
    setDetail(null);
    setDraft(emptyProjectDraft());
  }
  function closeInspector() {
    if (!inspector || inspectorClosing) return;
    setInspectorClosing(true);
    clearInspectorCloseTimer();
    inspectorCloseTimerRef.current = window.setTimeout(() => {
      setInspector(null);
      setInspectorClosing(false);
      inspectorCloseTimerRef.current = null;
    }, 180);
  }
  function openInspector(next: ProjectInspector) {
    clearInspectorCloseTimer();
    setInspectorClosing(false);
    setInspector(next);
  }
  function openCreate() { closeDetail(); createIdempotencyKeyRef.current = crypto.randomUUID(); setCreating(true); }

  return <div className="project-center">
    <div className="goal-summary-strip">
      <div><Briefcase size={16} /><span>全部项目</span><strong>{projects.length}</strong></div>
      <div><Rocket size={16} /><span>活跃项目</span><strong>{activeCount}</strong></div>
      <div><AlertTriangle size={16} /><span>有风险</span><strong>{riskCount}</strong></div>
    </div>
    {error && <div className="company-inline-error">{error}</div>}
    <section className="project-directory">
        <div className="company-section-heading goal-toolbar"><h2>项目</h2><span className="goal-toolbar-actions">
          <select aria-label="筛选项目状态" value={filter} onChange={(event) => setFilter(event.target.value as ProjectStatus | 'all')}><option value="all">全部状态</option>{Object.entries(projectStatusLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select>
          <button className="icon-btn" onClick={() => void loadProjects(selectedId)} title="刷新项目" aria-label="刷新项目"><RefreshCw size={15} /></button>
          <button className="icon-btn" onClick={openCreate} title="新建项目" aria-label="新建项目"><Plus size={16} /></button>
        </span></div>
      <div className="project-list">{loading && !projects.length ? <div className="goal-empty"><LoaderCircle className="spin" size={18} />加载项目</div> : projects.length ? projects.map((project) => {
        const lead = project.leadEmployeeId ? employees.find((employee) => employee.id === project.leadEmployeeId) : null;
        const ownership = project.lifecycleVersion < 2 ? `历史项目 · ${lead?.name || '负责人已归档'}` : lead ? `负责人 · ${lead.name}` : '负责人 · 由 Max 分配';
        return <button className={'project-list-item ' + (project.id === selectedId ? 'is-selected' : '')} onClick={() => { setCreating(false); setSelectedId(project.id); }} key={project.id}><span><strong>{project.title}</strong><i className={'project-status is-' + project.status}>{projectStatusLabels[project.status]}</i></span><small>{ownership}</small><p>{project.description || project.desiredOutcome || '未填写项目内容'}</p></button>;
      }) : <div className="goal-empty"><Briefcase size={22} /><span>暂无项目</span></div>}</div>
    </section>

    <CompanyDetailModal open={creating} title="新建项目" subtitle="确认后由 Max 自动规划并分配负责人" size="compact" onClose={() => setCreating(false)}>
      <form className="project-create-panel company-modal-form" onSubmit={(event) => void createProject(event)}><ProjectFields value={createDraft} onChange={setCreateDraft} employees={employees} compact /><button className="secondary-btn project-primary-action" type="submit" disabled={busy === 'create' || !createDraft.title.trim() || !createDraft.description.trim() || !createDraft.desiredOutcome.trim()}>{busy === 'create' ? <LoaderCircle className="spin" size={15} /> : <Play size={15} />}{busy === 'create' ? '正在启动' : '确认并启动'}</button></form>
    </CompanyDetailModal>

    <CompanyDetailModal open={Boolean(detail)} title="项目详情" size="workspace" onClose={inspector ? closeInspector : closeDetail} onBackdropClose={closeDetail} bare>
      {detail && <ProjectDetailWorkspace
        detail={detail}
        employees={employees}
        draft={draft}
        canDirectEdit={canDirectEdit}
        busy={busy}
        inspector={inspector}
        inspectorClosing={inspectorClosing}
        onCloseProject={closeDetail}
        onCloseInspector={closeInspector}
        onSave={saveProject}
        onDraftChange={setDraft}
        onAction={runAction}
        onRetryTask={retryTask}
        onOpenTask={(task) => openInspector({ kind: 'task', id: task.id })}
        onOpenArtifact={(artifact) => openInspector({ kind: 'artifact', id: artifact.id })}
      />}
    </CompanyDetailModal>
  </div>;
}

function ProjectDetailWorkspace({ detail, employees, draft, canDirectEdit, busy, inspector, inspectorClosing, onCloseProject, onCloseInspector, onSave, onDraftChange, onAction, onRetryTask, onOpenTask, onOpenArtifact }: {
  detail: ProjectDetailPayload;
  employees: Employee[];
  draft: ProjectEditorDraft;
  canDirectEdit: boolean;
  busy: string;
  inspector: ProjectInspector | null;
  inspectorClosing: boolean;
  onCloseProject: () => void;
  onCloseInspector: () => void;
  onSave: () => Promise<void>;
  onDraftChange: (value: ProjectEditorDraft) => void;
  onAction: (action: string, allowOverCapacity?: boolean) => Promise<void>;
  onRetryTask: (taskId: string) => Promise<void>;
  onOpenTask: (task: ProjectRuntimeTask) => void;
  onOpenArtifact: (artifact: ProjectArtifact) => void;
}) {
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [leftPanelWidth, setLeftPanelWidth] = useState<number | null>(null);
  const selectedTask = inspector?.kind === 'task' ? (detail.tasks || []).find((task) => task.id === inspector.id) || null : null;
  const selectedArtifact = inspector?.kind === 'artifact' ? (detail.artifacts || []).find((artifact) => artifact.id === inspector.id) || null : null;
  const hasInspector = Boolean(inspector);
  const clampLeftPanelWidth = (value: number) => {
    const rect = workspaceRef.current?.getBoundingClientRect();
    if (!rect) return value;
    return Math.min(Math.max(value, 480), Math.max(480, rect.width - 432));
  };
  const resolveLeftPanelWidth = () => {
    const rect = workspaceRef.current?.getBoundingClientRect();
    if (!rect) return leftPanelWidth || 480;
    return leftPanelWidth || clampLeftPanelWidth(Math.round((rect.width - 12) * .59));
  };
  const updateSplitFromClientX = (clientX: number) => {
    const rect = workspaceRef.current?.getBoundingClientRect();
    if (!rect) return;
    setLeftPanelWidth(clampLeftPanelWidth(clientX - rect.left));
  };
  const finishResize = () => document.body.classList.remove('project-workspace-resizing');
  useEffect(() => () => finishResize(), []);
  const workspaceStyle = leftPanelWidth ? { '--project-workspace-left-width': `${leftPanelWidth}px` } as React.CSSProperties : undefined;
  return <div ref={workspaceRef} className={'project-detail-workspace' + (hasInspector ? ' has-inspector' : '') + (inspectorClosing ? ' is-inspector-closing' : '')} style={workspaceStyle}>
    <section className="project-detail-panel">
      <header className="project-detail-panel-head"><div><span className={'project-status is-' + detail.project.status}>{projectStatusLabels[detail.project.status]}</span><h2>{detail.project.title}</h2><p>{projectOwnershipLabel(detail.project, employees)}</p></div><button className="icon-btn" onClick={onCloseProject} aria-label="关闭项目详情"><X size={18} /></button></header>
      <div className="project-detail-panel-scroll"><section className="project-detail">
        {canDirectEdit ? <ProjectFields value={draft} onChange={onDraftChange} employees={employees} /> : <ProjectBrief project={detail.project} />}
        {canDirectEdit && <div className="goal-save-row project-save-row"><button className="secondary-btn" onClick={() => void onSave()} disabled={Boolean(busy)}>{busy === 'save' ? <LoaderCircle className="spin" size={15} /> : <Save size={15} />}{busy === 'save' ? '保存中' : '保存'}</button></div>}
        <ProjectActions project={detail.project} launchOperation={detail.launchOperation} busy={busy} onAction={onAction} />
        <ProjectRuntime detail={detail} employees={employees} busy={busy} onRetryTask={onRetryTask} onOpenTask={onOpenTask} onOpenArtifact={onOpenArtifact} />
        <section className="goal-history project-history"><div className="company-section-heading"><h2>项目动态</h2><span>{detail.events.length}</span></div><div>{detail.events.slice().reverse().map((event) => <article key={event.id}><i /><span><strong>{projectEventLabels[event.type] || event.type}</strong><small>{new Date(event.createdAt).toLocaleString()}</small></span></article>)}</div></section>
      </section></div>
    </section>
    {hasInspector && <button
      type="button"
      className="project-workspace-splitter"
      role="separator"
      aria-label="调整项目详情与检查器宽度"
      aria-orientation="vertical"
      aria-valuemin={480}
      aria-valuemax={Math.max(480, Math.round((workspaceRef.current?.getBoundingClientRect().width || 912) - 432))}
      aria-valuenow={Math.round(resolveLeftPanelWidth())}
      onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); document.body.classList.add('project-workspace-resizing'); updateSplitFromClientX(event.clientX); }}
      onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) updateSplitFromClientX(event.clientX); }}
      onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); finishResize(); }}
      onPointerCancel={finishResize}
      onKeyDown={(event) => {
        const step = 24;
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const current = resolveLeftPanelWidth();
        const max = workspaceRef.current ? clampLeftPanelWidth(Number.MAX_SAFE_INTEGER) : current;
        setLeftPanelWidth(event.key === 'Home' ? 480 : event.key === 'End' ? max : clampLeftPanelWidth(current + (event.key === 'ArrowLeft' ? -step : step)));
      }}
    />}
    {selectedTask && <ProjectTaskInspector project={detail.project} workflowId={detail.workflow?.id || ''} task={selectedTask} onClose={onCloseInspector} onOpenArtifact={onOpenArtifact} onRetryTask={onRetryTask} />}
    {selectedArtifact && <ProjectArtifactInspector artifact={selectedArtifact} onClose={onCloseInspector} />}
  </div>;
}

function ProjectTaskInspector({ project, workflowId, task, onClose, onOpenArtifact, onRetryTask }: { project: CompanyProject; workflowId: string; task: ProjectRuntimeTask; onClose: () => void; onOpenArtifact: (artifact: ProjectArtifact) => void; onRetryTask: (taskId: string) => Promise<void> }) {
  const [detail, setDetail] = useState<ProjectTaskSessionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const refresh = async () => {
    if (!workflowId) return;
    try {
      const result = await companyRequest<{ detail: ProjectTaskSessionDetail }>(`/api/workflows/${encodeURIComponent(workflowId)}/tasks/${encodeURIComponent(task.id)}`);
      setDetail(result.detail); setError('');
    } catch (nextError) { setError(nextError instanceof Error ? nextError.message : '工作会话加载失败。'); }
    finally { setLoading(false); }
  };
  useEffect(() => { setDetail(null); setLoading(true); void refresh(); const timer = window.setInterval(() => void refresh(), 1800); return () => window.clearInterval(timer); }, [workflowId, task.id]);
  const latestRun = detail?.runs?.at(-1) || null;
  const presentation = latestRun?.presentation || null;
  const events = detail?.events?.length ? detail.events : detail?.runtimeEvents || [];
  const taskArtifacts = detail?.artifacts || [];
  const currentTaskStatus = detail?.task.status || task.status;
  const canGuide = Boolean(project.threadId) && ['running', 'waiting_input'].includes(currentTaskStatus);
  async function sendGuidance() {
    if ((!message.trim() && !file) || sending || !workflowId || !project.threadId) return;
    setSending(true); setError('');
    try {
      let attachmentIds: string[] = [];
      if (file) {
        setUploading(true);
        const response = await fetch(`/api/attachments?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.attachment?.id) throw new Error(data.error || '附件上传失败。');
        attachmentIds = [data.attachment.id];
      }
      await companyRequest(`/api/threads/${encodeURIComponent(project.threadId)}/collaboration/interventions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workflowId, taskId: task.id, action: 'message', message: message.trim(), attachmentIds, idempotencyKey: crypto.randomUUID() }) });
      setMessage(''); setFile(null); await refresh();
    } catch (nextError) { setError(nextError instanceof Error ? nextError.message : '补充指令发送失败。'); }
    finally { setUploading(false); setSending(false); }
  }
  return <section className="project-inspector project-task-inspector" aria-label={`${task.title || '任务'}工作会话`}>
    <header className="project-inspector-head"><div><small>{task.assigneeAgentId || 'Agent'} · {detail?.task.runtimeId || latestRun?.runtimeId || 'Runtime'}</small><h2>{task.title || '未命名任务'}</h2><p>{projectTaskStatusLabels[currentTaskStatus] || currentTaskStatus} · 工作会话</p></div><button className="icon-btn" onClick={onClose} aria-label="关闭任务会话"><X size={18} /></button></header>
    <div className="project-inspector-scroll">
      {loading && !detail && <div className="project-inspector-empty"><LoaderCircle className="spin" size={17} />正在载入 Agent 工作会话</div>}
      {error && <div className="company-inline-error">{error}</div>}
      {detail && <>
        <div className="project-task-session-meta"><span>{latestRun ? `${latestRun.runtimeId || 'Runtime'} · ${latestRun.status}` : '尚未启动 Run'}</span><span>{detail.parents?.length || 0} 个上游 · {detail.children?.length || 0} 个下游</span><span>{taskArtifacts.length} 个产物</span></div>
        {presentation?.approval && <section className="project-task-session-notice"><strong>{presentation.approval.title || '等待操作确认'}</strong><small>{presentation.approval.command || presentation.approval.tool || 'Agent 请求执行受控操作'}</small></section>}
        {presentation?.clarification && <section className="project-task-session-notice"><strong>等待你的补充</strong><small>{presentation.clarification.question}</small></section>}
        {presentation?.content ? <section className="project-task-session-output"><RichMarkdown content={presentation.content} threadId={project.threadId} /></section> : <section className="project-task-session-events">{events.map((event) => <article key={event.id}><i /><span><strong>{event.title || event.detail || event.payload?.title || event.payload?.detail || event.type}</strong><small>{new Date(event.createdAt).toLocaleString()}</small></span></article>)}{!events.length && <div className="project-inspector-empty">Agent 尚未产生可展示的内容。</div>}</section>}
        {currentTaskStatus === 'failed' && <button type="button" className="secondary-btn" onClick={() => void onRetryTask(task.id)}><RefreshCw size={14} />重试任务</button>}
        {taskArtifacts.length > 0 && <section className="project-task-session-artifacts"><h3>交付产物</h3>{taskArtifacts.map((artifact) => <button key={artifact.id} type="button" onClick={() => onOpenArtifact(artifact)}><FileText size={14} /><span><strong>{artifact.path.split('/').at(-1) || '产物'}</strong><small>{artifact.path}</small></span><ChevronRight size={14} /></button>)}</section>}
      </>}
    </div>
    {canGuide ? <footer className="project-inspector-composer">{file && <div className="project-inspector-attachment"><FileText size={13} /><span>{file.name}</span><button type="button" onClick={() => setFile(null)} aria-label={`移除 ${file.name}`}><X size={12} /></button></div>}<input ref={inputRef} className="file-input" type="file" onChange={(event) => setFile(event.target.files?.[0] || null)} /><button type="button" className="top-icon-btn" onClick={() => inputRef.current?.click()} aria-label="添加附件" title="添加附件"><Plus size={15} /></button><textarea value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') void sendGuidance(); }} placeholder="补充方向、资料或约束…" rows={2} /><button type="button" className="send-btn" disabled={(!message.trim() && !file) || sending || uploading} onClick={() => void sendGuidance()} aria-label="发送引导"><ArrowUp size={14} /></button></footer> : <footer className="project-inspector-readonly">{currentTaskStatus === 'completed' ? '任务已完成，工作会话仅供查看。' : '当前任务不接受补充指令。'}</footer>}
  </section>;
}

function ProjectArtifactInspector({ artifact, onClose }: { artifact: ProjectArtifact; onClose: () => void }) {
  const [content, setContent] = useState('');
  const [kind, setKind] = useState<'text' | 'image' | 'pdf' | 'binary'>('text');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const previewUrl = `/api/rich-preview?${new URLSearchParams({ path: artifact.path }).toString()}`;
  useEffect(() => { let cancelled = false; setLoading(true); setError(''); const extension = artifact.path.split('.').at(-1)?.toLowerCase() || ''; const nextKind = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(extension) ? 'image' : extension === 'pdf' ? 'pdf' : ['md', 'mdx', 'txt', 'json', 'csv', 'html', 'htm'].includes(extension) ? 'text' : 'binary'; setKind(nextKind); if (nextKind !== 'text') { setLoading(false); return; } void fetch(previewUrl).then(async (response) => { if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '文件预览失败。'); return response.text(); }).then((value) => { if (!cancelled) setContent(value); }).catch((nextError) => { if (!cancelled) setError(nextError instanceof Error ? nextError.message : '文件预览失败。'); }).finally(() => { if (!cancelled) setLoading(false); }); return () => { cancelled = true; }; }, [artifact.id, artifact.path]);
  return <section className="project-inspector project-artifact-inspector" aria-label={`${artifact.path.split('/').at(-1) || '交付物'}预览`}><header className="project-inspector-head"><div><small>交付证据 · {artifact.status === 'published' ? '已归档' : artifact.status}</small><h2>{artifact.path.split('/').at(-1) || '交付物'}</h2><p title={artifact.path}>{artifact.path}</p></div><button className="icon-btn" onClick={onClose} aria-label="关闭交付物预览"><X size={18} /></button></header><div className="project-inspector-scroll project-artifact-preview">{loading && <div className="project-inspector-empty"><LoaderCircle className="spin" size={17} />正在读取交付物</div>}{error && <div className="company-inline-error">{error}</div>}{!loading && !error && kind === 'text' && <RichMarkdown content={content} />}{!loading && !error && kind === 'image' && <img src={previewUrl} alt={artifact.path.split('/').at(-1) || '交付物'} />}{!loading && !error && kind === 'pdf' && <iframe src={previewUrl} title={artifact.path.split('/').at(-1) || '交付物'} />}{!loading && !error && kind === 'binary' && <div className="project-inspector-empty">该文件类型暂不支持直接预览。</div>}</div><footer className="project-artifact-footer"><button type="button" className="secondary-btn" onClick={() => void (window as any).frakioDesktop?.showItemInFolder?.(artifact.path)}><FolderOpen size={14} />在 Finder 中显示</button></footer></section>;
}

function projectOwnershipLabel(project: CompanyProject, employees: Employee[]) {
  const lead = project.leadEmployeeId ? employees.find((employee) => employee.id === project.leadEmployeeId) : null;
  if (project.lifecycleVersion < 2) return `历史项目 · ${lead?.name || '负责人已归档'}`;
  return lead ? `项目负责人 · ${lead.name}` : '项目负责人 · 由 Max 分配';
}

function ProjectBrief({ project }: { project: CompanyProject }) {
  return <section className="project-brief-view">
    <div><span>任务内容</span><p>{project.description || '未填写'}</p></div>
    <div><span>期望结果</span><p>{project.desiredOutcome || '未填写'}</p></div>
  </section>;
}

const projectTaskStatusLabels: Record<string, string> = {
  pending_confirmation: '待确认',
  ready: '待执行',
  waiting_dependency: '等待依赖',
  running: '执行中',
  waiting_input: '等待输入',
  review: '待验收',
  completed: '已完成',
  failed: '失败',
  paused: '已暂停',
  cancelled: '已结束',
};

function ProjectRuntime({ detail, employees, busy, onRetryTask, onOpenTask, onOpenArtifact }: { detail: ProjectDetailPayload; employees: Employee[]; busy: string; onRetryTask: (taskId: string) => Promise<void>; onOpenTask: (task: ProjectRuntimeTask) => void; onOpenArtifact: (artifact: ProjectArtifact) => void }) {
  const tasks = detail.tasks || [];
  const artifacts = detail.artifacts || [];
  const operation = detail.launchOperation;
  const phaseLabel = operation?.status === 'failed'
    ? operation.lastError || '启动失败'
    : detail.project.status === 'pending_confirmation'
      ? '等待确认'
      : detail.project.status === 'starting'
        ? operation?.phase === 'dispatched' ? 'Max 正在规划任务' : '正在准备项目环境'
        : tasks.length ? `${tasks.filter((task) => task.status === 'completed').length} / ${tasks.length} 项已完成` : projectStatusLabels[detail.project.status];
  return <>
    <section className="project-runtime" aria-label="实时执行">
      <div className="company-section-heading"><div><h2>实时执行</h2><span>{tasks.length}</span></div><small>{phaseLabel}</small></div>
      {tasks.length ? <div className="project-runtime-list">{tasks.map((task) => {
        const employee = employees.find((item) => item.agentId === task.assigneeAgentId);
        const status = projectTaskStatusLabels[task.status] || task.status;
        return <button type="button" className={'project-runtime-row is-' + task.status} key={task.id} onClick={() => onOpenTask(task)} aria-label={`打开 ${employee?.name || task.assigneeAgentId || 'Agent'} 的任务：${task.title || '未命名任务'}`}>
          {employee ? <span className="project-runtime-agent"><EmployeeAvatar employee={employee} size="sm" /><span><strong>{employee.name}</strong><small>{employee.role || 'Agent'}</small></span></span> : <span className="project-runtime-agent"><span className="project-agent-placeholder"><Activity size={14} /></span><span><strong>{task.assigneeAgentId || '待分配'}</strong><small>Agent</small></span></span>}
          <span className="project-runtime-task"><strong>{task.title || '未命名任务'}</strong><small>{task.activity?.displayName || task.activity?.target || task.description || status}</small></span>
          <span className={'project-task-status is-' + task.status}>{task.status === 'running' && <LoaderCircle className="spin" size={12} />}{status}</span>
          <ChevronRight size={14} aria-hidden="true" />
        </button>;
      })}</div> : <div className="project-runtime-empty"><Activity size={18} /><span>{phaseLabel}</span></div>}
    </section>
    {artifacts.length > 0 && <section className="project-artifacts"><div className="company-section-heading"><div><h2>交付证据</h2><span>{artifacts.length}</span></div></div><div>{artifacts.map((artifact) => <button type="button" key={artifact.id} onClick={() => onOpenArtifact(artifact)} aria-label={`打开交付物 ${artifact.path.split('/').at(-1) || artifact.path}`}><FileText size={15} /><span><strong>{artifact.path.split('/').at(-1) || artifact.path}</strong><small>{artifact.path}</small></span><em>{artifact.status === 'published' ? '已归档' : artifact.status}</em><ChevronRight size={14} /></button>)}</div></section>}
  </>;
}

function ProjectFields({ value, onChange, employees, disabled = false, compact = false }: { value: ProjectEditorDraft; onChange: (value: ProjectEditorDraft) => void; employees: Employee[]; disabled?: boolean; compact?: boolean }) {
  return <div className={'project-fields ' + (compact ? 'is-compact' : '')}>
    <label className="span-two"><span>项目名称</span><input aria-label="项目名称" value={value.title} onChange={(event) => onChange({ ...value, title: event.target.value })} disabled={disabled} /></label>
    <label className="span-two"><span>任务内容</span><textarea aria-label="任务内容" value={value.description} onChange={(event) => onChange({ ...value, description: event.target.value })} disabled={disabled} rows={compact ? 4 : 3} /></label>
    <label className="span-two"><span>期望结果</span><textarea aria-label="期望结果" value={value.desiredOutcome} onChange={(event) => onChange({ ...value, desiredOutcome: event.target.value })} disabled={disabled} rows={compact ? 3 : 3} /></label>
    <label className="span-two"><span>项目负责人</span><select aria-label="项目负责人" value={value.leadEmployeeId} onChange={(event) => onChange({ ...value, leadEmployeeId: event.target.value })} disabled={disabled}><option value="">由 Max 分配</option>{employees.map((employee) => <option value={employee.id} key={employee.id}>{employee.name} · {employee.role}</option>)}</select></label>
  </div>;
}

function ProjectActions({ project, launchOperation, busy, onAction }: { project: CompanyProject; launchOperation?: ProjectLaunchOperation | null; busy: string; onAction: (action: string) => Promise<void> }) {
  if (project.lifecycleVersion < 2) return <div className="project-legacy-note">历史项目仅供查看</div>;
  const actions: Array<{ id: string; label: string; icon: React.ReactNode; danger?: boolean }> = [];
  if (project.status === 'draft') actions.push({ id: 'submit', label: '提交确认', icon: <ArrowUpRight size={15} /> });
  if (['draft', 'pending_confirmation'].includes(project.status)) actions.push({ id: 'confirm', label: '确认并启动', icon: <Play size={15} /> });
  if (project.status === 'starting' && launchOperation?.status === 'failed') actions.push({ id: 'retry-launch', label: '重试启动', icon: <RefreshCw size={15} /> });
  if (['starting', 'running', 'blocked'].includes(project.status)) actions.push({ id: 'pause', label: '暂停', icon: <Pause size={15} /> });
  if (project.status === 'paused') actions.push({ id: 'resume', label: '恢复', icon: <Play size={15} /> });
  if (!['completed', 'failed', 'cancelled', 'archived'].includes(project.status)) actions.push({ id: 'cancel', label: '取消', icon: <X size={15} />, danger: true });
  return actions.length ? <div className="goal-actions project-actions">{actions.map((action) => <button className={action.danger ? 'is-danger' : ''} disabled={Boolean(busy)} onClick={() => void onAction(action.id)} key={action.id}>{busy === action.id ? <LoaderCircle className="spin" size={15} /> : action.icon}{action.label}</button>)}</div> : null;
}
