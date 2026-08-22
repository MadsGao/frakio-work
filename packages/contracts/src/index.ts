export type ApiError = {
  error: string;
  code?: string;
  details?: Record<string, unknown>;
};

export type RuntimeId = 'hermes' | 'pi' | 'codex' | 'claude' | (string & {});
export type HarnessId = 'native' | 'hermes' | 'codex' | 'claude';

export type ChannelType =
  | 'weixin'
  | 'feishu'
  | 'telegram'
  | 'discord'
  | 'slack'
  | 'whatsapp'
  | 'matrix'
  | 'dingtalk'
  | 'qqbot'
  | 'wecom';

export type ChannelAccountMultiplicity = 'single' | 'multiple';
export type ChannelConversationKind = 'direct' | 'group' | 'channel' | 'topic';
export type ChannelAccountStatus = 'draft' | 'connecting' | 'connected' | 'degraded' | 'disconnected' | 'error';

export type ChannelCapabilities = {
  accountMultiplicity: ChannelAccountMultiplicity;
  conversationTypes: ChannelConversationKind[];
  supportsInbound: boolean;
  supportsOutbound: boolean;
  supportsMedia: boolean;
  supportsStreaming: boolean;
  supportsQrLogin: boolean;
  nativeAdapter?: 'ready' | 'planned';
};

export type Channel = {
  id: string;
  type: ChannelType;
  name: string;
  status: ChannelAccountStatus;
  capabilities: ChannelCapabilities;
  createdAt: string;
  updatedAt: string;
};

export type ChannelAccount = {
  id: string;
  channelId: string;
  accountKey: string;
  displayName: string;
  status: ChannelAccountStatus;
  defaultAgentId: string;
  credentialRef: string;
  capabilities: ChannelCapabilities;
  lastConnectedAt?: string | null;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
};

export type ExternalConversationRef = {
  channelAccountId: string;
  externalConversationId: string;
  kind: ChannelConversationKind;
  title?: string;
  threadId?: string;
};

export type ExternalMessage = {
  channelAccountId: string;
  externalConversationId: string;
  externalMessageId: string;
  senderId: string;
  senderName?: string;
  direction: 'inbound' | 'outbound';
  content: unknown;
  receivedAt: string;
};

export type AgentExecutionPolicy = {
  defaultHarnessId: HarnessId;
  permissionProfileId: string;
};

export type RuntimeCapability = {
  streaming: boolean;
  tools: boolean;
  approvals: boolean;
  steering: boolean;
  cancellation: boolean;
  sessionResume: boolean;
  customModels: boolean;
  managedCredentials: boolean;
  workTasks: boolean;
  contextUsage?: boolean;
  compaction?: boolean;
};

export type RuntimeControlCapability = 'native' | 'host' | 'unsupported' | 'unobservable';

export type RuntimeAdapterCapabilities = {
  contextUsage: RuntimeControlCapability;
  compaction: RuntimeControlCapability;
  recovery: RuntimeControlCapability;
  cancellation: RuntimeControlCapability;
  permissions: RuntimeControlCapability;
};

export type RuntimeCapabilitySupport = 'supported' | 'partial' | 'unsupported' | 'unknown';

export type RuntimeCapabilitySnapshot = {
  runtimeId: RuntimeId;
  capabilities: Record<keyof RuntimeCapability | string, RuntimeCapabilitySupport>;
  source: 'probe' | 'runtime_receipt' | 'static_fallback';
  evidence: Record<string, unknown>;
  runtimeVersion: string;
  runtimeBuildId?: string;
  runtimeSource?: RuntimeBinding['source'] | '';
  authFingerprint: string;
  checkedAt: string;
  expiresAt: string;
};

export type RuntimeInstallation = {
  runtimeId: RuntimeId;
  kind: 'core' | 'channel';
  status: 'ready' | 'missing' | 'discoverable' | 'broken' | 'incompatible' | 'disabled' | 'error';
  installed: boolean;
  version: string;
  command?: string;
  authMode?: 'frakio-managed' | 'none';
  detail?: string;
  checkedAt: string;
};

export type RuntimeDefinition = {
  id: RuntimeId;
  name: string;
  kind: 'core' | 'channel';
  bundled: boolean;
  enabled: boolean;
  capabilities: RuntimeCapability;
  installation?: RuntimeInstallation;
  activeBinding?: RuntimeBinding | null;
};

export type AgentRuntimePolicy = {
  defaultRuntimeId: RuntimeId;
  allowedRuntimeIds: RuntimeId[];
  permissionProfileId: string;
  defaultHarnessId?: HarnessId;
};

export type AgentDefaultRunSettings = {
  reasoningEffort?: string;
  speedMode?: string;
};

export type ThreadKind = 'workspace' | 'home' | 'colleague-group' | 'exchange';

export type ThreadAgentHarnessBinding = {
  agentId: string;
  harnessId: HarnessId;
  boundAt: string;
  source: 'thread_created' | 'legacy_migration' | 'explicit_migration';
  bindingRevision: number;
};

export type AgentOwnership = {
  identity: 'frakio';
  memory: 'frakio';
  runtimeProfile: 'hermes' | 'none';
};

export type CompanyStatus = 'setup_required' | 'ready' | 'paused';
export type CompanyRoleSlug = 'chief_assistant' | 'ceo' | 'recruiting_lead' | (string & {});
export type EmploymentStatus = 'active' | 'archived';
export type EmployeePresence = 'available' | 'working' | 'waiting_approval' | 'stopping' | 'waiting_config' | 'paused' | 'offline' | 'archived';
export type EmployeeWorkDimension = 'analysis' | 'creativity' | 'execution' | 'risk' | 'collaboration' | 'learning';

export type EmployeeAvatarConfig = {
  skinTone: string;
  hairColor: string;
  hairStyle: 'short' | 'wave' | 'crop' | 'bob';
  accessory: 'none' | 'glasses' | 'headset';
  background: string;
};

export type EmployeeProfile = Record<string, unknown> & {
  color?: string;
  avatarUrl?: string;
  soul?: string;
  scope?: string;
  model?: string;
  identity: { genderPresentation: '' | 'female' | 'male' | 'neutral'; ageBand: '' | '20s' | '30s' | '40s' | '50s_plus'; personality: string };
  workDimensions: Record<EmployeeWorkDimension, number>;
  companyFamiliarity: number;
  verifiedPerformance: number;
  capacity: number;
  presenceOverride: 'auto' | 'paused' | 'offline';
  avatarConfig: EmployeeAvatarConfig;
  cv?: { version: number; entries: Array<{ id: string; projectId: string; title: string; summary: string; outcome: string; evidence: Array<Record<string, unknown>>; verifierEmployeeId: string; publishedAt: string }> };
};

export type CompanyPolicy = {
  instructionPrecedence: string[];
  autonomy: { mode: 'event_driven' | 'scheduled_review' | 'continuous'; reviewIntervalMinutes: number; maxActionsPerCycle: number; maxMeetingRounds: number; maxActiveRunsPerAgent: number };
  recruitment: { mode: 'manual' | 'automatic'; maxEmployees: number | null; allowedModelIds: string[]; maxNewEmployeesPerProject: number | null };
  approvals: { goalConfirmation: 'user'; projectLaunch: 'user'; externalActions: 'user' | 'policy'; destructiveActions: 'user'; budgetIncrease: 'user' };
  billing: { baseCurrency: 'CNY'; acceptedPriceCurrencies: Array<'CNY' | 'USD'>; hardBudgetDefault: boolean };
  timezone: string;
};

export type Company = {
  id: string;
  name: string;
  status: CompanyStatus;
  baseCurrency: 'CNY';
  timezone: string;
  policy: CompanyPolicy;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type Employee = {
  id: string;
  agentId: string;
  sourceAgentId: string;
  name: string;
  role: string;
  employmentStatus: EmploymentStatus;
  profile: EmployeeProfile;
  revision: number;
  presence?: EmployeePresence;
  load?: { capacity: number; assigned: number; available: number; utilization: number; activeRuns: number };
  createdAt: string;
  updatedAt: string;
};

export type EmployeeIdentityRevision = {
  id: string;
  employeeId: string;
  revision: number;
  snapshot: Employee;
  reason: string;
  createdAt: string;
};

export type EmployeeExperienceStatus = 'draft' | 'pending_verification' | 'verified' | 'disputed' | 'rejected' | 'published';
export type EmployeeExperience = {
  id: string;
  employeeId: string;
  companyId: string;
  projectId: string;
  taskId: string;
  deliverableId: string;
  status: EmployeeExperienceStatus;
  title: string;
  summary: string;
  claimedOutcome: string;
  evidence: Array<{ type?: string; id?: string; note?: string }>;
  verifierEmployeeId: string;
  verifierNote: string;
  arbitrationNote: string;
  cvVersion: number;
  memoryId: string;
  createdAt: string;
  updatedAt: string;
  verifiedAt: string | null;
  publishedAt: string | null;
  projectTitle?: string;
  verifierName?: string;
};

export type CompanyRole = {
  id: string;
  slug: CompanyRoleSlug;
  name: string;
  required: boolean;
  employeeId: string;
  revision: number;
  employee?: Employee | null;
  createdAt: string;
  updatedAt: string;
};

export type CompanySnapshot = {
  company: Company;
  roles: CompanyRole[];
  employees: Employee[];
};

export type CompanyEvent = {
  id: string;
  cursor: number;
  idempotencyKey: string;
  type: string;
  aggregateType: string;
  aggregateId: string;
  actorType: string;
  actorId: string;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type GoalStatus = 'draft' | 'pending_confirmation' | 'active' | 'at_risk' | 'paused' | 'achieved' | 'cancelled';
export type GoalPriority = 'low' | 'normal' | 'high' | 'critical';
export type GoalSource = 'manual' | 'iris' | 'conversation' | 'import';

export type GoalMetric = {
  id: string;
  name: string;
  current: number;
  target: number;
  unit: string;
  weight: number;
};

export type GoalProjectLink = {
  id: string;
  goalId: string;
  projectId: string;
  weight: number;
  progress: number;
  createdAt: string;
  updatedAt: string;
};

export type CompanyGoal = {
  id: string;
  companyId: string;
  title: string;
  description: string;
  desiredOutcome: string;
  source: GoalSource;
  sourceThreadId: string;
  parentGoalId: string;
  ownerEmployeeId: string;
  status: GoalStatus;
  priority: GoalPriority;
  dueAt: string | null;
  metrics: GoalMetric[];
  progress: number;
  metricProgress: number | null;
  projectProgress: number | null;
  projectLinks: GoalProjectLink[];
  revision: number;
  confirmedAt: string | null;
  achievedAt: string | null;
  cancelledAt: string | null;
  createdByActorType: 'user' | 'agent' | 'system';
  createdByActorId: string;
  createdAt: string;
  updatedAt: string;
};

export type GoalRevision = {
  id: string;
  goalId: string;
  revision: number;
  snapshot: CompanyGoal;
  reason: string;
  actorType: 'user' | 'agent' | 'system';
  actorId: string;
  createdAt: string;
};

export type GoalSnapshot = {
  goal: CompanyGoal;
  revisions: GoalRevision[];
  events: CompanyEvent[];
};

export type ProjectStatus =
  | 'draft'
  | 'pending_confirmation'
  | 'starting'
  | 'running'
  | 'blocked'
  | 'lead_review'
  | 'max_review'
  | 'publishing'
  | 'completed'
  | 'failed'
  | 'paused'
  | 'cancelled'
  | 'archived'
  /** @deprecated Lifecycle v1 compatibility. */
  | 'proposal'
  /** @deprecated Lifecycle v1 compatibility. */
  | 'planning'
  /** @deprecated Lifecycle v1 compatibility. */
  | 'active'
  /** @deprecated Lifecycle v1 compatibility. */
  | 'at_risk'
  /** @deprecated Lifecycle v1 compatibility. */
  | 'in_review';
export type ProjectAssignmentMode = 'auto' | 'manual';
export type ProjectSize = 'small' | 'normal' | 'large';
export type ProjectSource = 'manual' | 'iris' | 'max' | 'goal' | 'conversation' | 'import';
export type ProjectMemberRole = 'lead' | 'member' | 'reviewer';
export type ProjectChangeRequestStatus = 'pending_confirmation' | 'approved' | 'rejected' | 'cancelled';

export type ProjectMilestone = {
  id: string;
  title: string;
  dueAt: string | null;
  status: 'pending' | 'active' | 'completed' | 'cancelled';
  progress: number;
};

export type ProjectDeliverable = {
  id: string;
  title: string;
  description: string;
  status: 'pending' | 'in_progress' | 'in_review' | 'accepted' | 'rejected';
  ownerEmployeeId: string;
};

export type CompanyProject = {
  id: string;
  companyId: string;
  title: string;
  description: string;
  desiredOutcome: string;
  source: ProjectSource;
  sourceThreadId: string;
  status: ProjectStatus;
  lifecycleVersion: number;
  assignmentMode: ProjectAssignmentMode;
  threadId: string;
  workspaceId: string;
  workflowId: string;
  size: ProjectSize;
  capacityPoints: number;
  priority: GoalPriority;
  dueAt: string | null;
  leadEmployeeId: string;
  workspaceIds: string[];
  milestones: ProjectMilestone[];
  deliverables: ProjectDeliverable[];
  revision: number;
  proposedAt: string | null;
  confirmedAt: string | null;
  startedAt: string | null;
  leadReviewedAt: string | null;
  maxReviewedAt: string | null;
  publishedAt: string | null;
  completedAt: string | null;
  failedAt: string | null;
  cancelledAt: string | null;
  createdByActorType: 'user' | 'agent' | 'system';
  createdByActorId: string;
  createdAt: string;
  updatedAt: string;
  load?: { assigned: number; capacity: number; available: number; utilization: number };
  progress?: number;
};

export type ProjectLaunchOperation = {
  id: string;
  projectId: string;
  idempotencyKey: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  phase: 'project_confirmed' | 'workspace_created' | 'thread_created' | 'workflow_created' | 'dispatched' | 'completed';
  threadId: string;
  workspaceId: string;
  workflowId: string;
  attempt: number;
  lastError: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type ProjectRevision = {
  id: string;
  projectId: string;
  revision: number;
  snapshot: CompanyProject;
  reason: string;
  actorType: 'user' | 'agent' | 'system';
  actorId: string;
  createdAt: string;
};

export type ProjectMembership = {
  id: string;
  projectId: string;
  employeeId: string;
  role: ProjectMemberRole;
  allocationPoints: number;
  status: 'proposed' | 'active' | 'paused' | 'removed';
  createdAt: string;
  updatedAt: string;
  employee?: Employee | null;
};

export type ProjectChangeRequest = {
  id: string;
  projectId: string;
  status: ProjectChangeRequestStatus;
  title: string;
  reason: string;
  patch: Record<string, unknown>;
  requestedByActorType: 'user' | 'agent' | 'system';
  requestedByActorId: string;
  decidedByActorType: 'user' | 'agent' | 'system' | '';
  decidedByActorId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type ProjectSnapshot = {
  project: CompanyProject;
  launchOperation?: ProjectLaunchOperation | null;
  revisions: ProjectRevision[];
  memberships: ProjectMembership[];
  changeRequests: ProjectChangeRequest[];
  goalLinks: GoalProjectLink[];
  events: CompanyEvent[];
};

export type RecruitmentRequestStatus = 'pending_approval' | 'approved' | 'onboarding' | 'hired' | 'rejected' | 'cancelled' | 'failed';
export type RecruitmentCandidateStatus = 'proposed' | 'selected' | 'rejected' | 'hired';
export type OnboardingAttemptStatus = 'pending' | 'running' | 'completed' | 'failed';

export type RecruitmentCandidate = {
  id: string;
  requestId: string;
  name: string;
  role: string;
  status: RecruitmentCandidateStatus;
  seed: string;
  profile: EmployeeProfile;
  cv: {
    version: number;
    authoredByRole: 'recruiting_lead';
    summary: string;
    strengths: Array<{ dimension: EmployeeWorkDimension; score: number }>;
    requirements: string[];
    projectExperience: never[];
    verifiedProjectExperience: never[];
    companyFamiliarity: 0;
    verifiedPerformance: 0;
    evidenceNote: string;
  };
  createdAt: string;
  updatedAt: string;
};

export type OnboardingAttempt = {
  id: string;
  requestId: string;
  candidateId: string;
  idempotencyKey: string;
  status: OnboardingAttemptStatus;
  attempts: number;
  agentId: string;
  employeeId: string;
  projectMembershipId: string;
  input: { model?: string; defaultRuntimeId?: RuntimeId; defaultHarnessId?: HarnessId };
  output: Record<string, unknown>;
  error: string;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type RecruitmentRequest = {
  id: string;
  companyId: string;
  projectId: string;
  title: string;
  role: string;
  description: string;
  headcount: number;
  status: RecruitmentRequestStatus;
  requirements: string[];
  selectedCandidateId: string;
  onboardingConfig: { model?: string; defaultRuntimeId?: RuntimeId; defaultHarnessId?: HarnessId };
  requestedBy: { type: 'user' | 'agent'; id: string };
  idempotencyKey: string;
  error: string;
  revision: number;
  approvedAt: string | null;
  completedAt: string | null;
  candidates?: RecruitmentCandidate[];
  attempts?: OnboardingAttempt[];
  createdAt: string;
  updatedAt: string;
};

export type DiscussionScope = 'company' | 'project' | 'goal';
export type DiscussionType = 'discussion' | 'meeting' | 'blocker' | 'decision';
export type DiscussionStatus = 'open' | 'escalated' | 'resolved' | 'closed';
export type DiscussionAuthority = 'lead' | 'max' | 'user';
export type DiscussionMessageKind = 'comment' | 'question' | 'proposal' | 'blocker' | 'decision' | 'status';

export type CompanyDiscussion = {
  id: string;
  companyId: string;
  scope: DiscussionScope;
  scopeId: string;
  projectId: string;
  goalId: string;
  type: DiscussionType;
  status: DiscussionStatus;
  title: string;
  summary: string;
  decisionAuthority: DiscussionAuthority;
  escalationLevel: number;
  currentRound: number;
  maxRounds: number;
  openedBy: { type: 'user' | 'agent'; id: string };
  resolvedBy: { type: '' | 'user' | 'agent'; id: string };
  resolution: string;
  idempotencyKey: string;
  revision: number;
  resolvedAt: string | null;
  messageCount?: number;
  participantCount?: number;
  createdAt: string;
  updatedAt: string;
};

export type DiscussionParticipant = {
  id: string;
  discussionId: string;
  employeeId: string;
  actorType: 'user' | 'agent';
  actorId: string;
  role: 'initiator' | 'decision_owner' | 'participant';
  status: 'active' | 'left';
  employee?: Employee | null;
  createdAt: string;
  updatedAt: string;
};

export type DiscussionMessage = {
  id: string;
  discussionId: string;
  parentId: string;
  actorType: 'user' | 'agent';
  actorId: string;
  employeeId: string;
  kind: DiscussionMessageKind;
  body: string;
  round: number;
  idempotencyKey: string;
  metadata: Record<string, unknown>;
  employee?: Employee | null;
  createdAt: string;
};

export type DiscussionSnapshot = {
  discussion: CompanyDiscussion;
  participants: DiscussionParticipant[];
  messages: DiscussionMessage[];
  authority: { type: 'user' | 'agent'; id: string; employee?: Employee | null };
  events: CompanyEvent[];
  idempotentReplay?: boolean;
};

export type MemoryScope = 'user' | 'agent' | 'company' | 'project' | 'vault' | 'thread';
export type MemoryStatus = 'candidate' | 'accepted' | 'paused' | 'superseded' | 'rejected' | 'forgotten';

export type MemoryEvent = {
  id: string;
  idempotencyKey: string;
  memoryId: string;
  type: 'memory.proposed' | 'memory.accepted' | 'memory.updated' | 'memory.forgotten' | 'memory.purged' | 'projection.published' | string;
  actorType: 'user' | 'runtime' | 'policy' | 'system' | string;
  actorId: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'completed' | 'failed';
  error: string;
  createdAt: string;
  processedAt: string | null;
};

export type ContextReceipt = {
  id: string;
  threadId: string;
  runId: string;
  runtimeId: RuntimeId | '';
  agentId: string;
  query: string;
  memoryRevision: string;
  included: Array<{ id: string; scope: MemoryScope; kind: MemoryEntry['kind']; reason: string }>;
  excluded: Array<{ id: string; reason: string }>;
  createdAt: string;
};

export type ThreadContextAuthority = 'user_confirmed' | 'tool_verified' | 'system_recorded' | 'agent_proposed' | 'inferred';

export type ThreadContextEvent = {
  id: string;
  threadId: string;
  cursor: number;
  eventType: 'message.created' | 'message.corrected' | 'message.tombstoned' | 'tool.completed' | 'task.changed' | 'artifact.changed' | 'handoff.created' | 'handoff.completed' | 'handoff.failed' | string;
  actorType: 'user' | 'agent' | 'tool' | 'system';
  actorId: string;
  sourceId: string;
  sourceRevision: number;
  parentEventId: string;
  visibility: 'public' | 'internal';
  scope: 'thread' | 'workspace' | 'personal';
  authority: ThreadContextAuthority;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type ThreadStateItem = {
  id: string;
  type: 'goal' | 'decision' | 'requirement' | 'constraint' | 'task' | 'artifact' | 'finding' | 'risk' | 'open_question';
  status: 'active' | 'resolved' | 'superseded' | 'tombstoned';
  statement: string;
  authority: ThreadContextAuthority;
  scope: 'thread' | 'workspace';
  sourceEventIds: string[];
  sourceMessageIds: string[];
  relatedTaskIds: string[];
  relatedArtifactIds: string[];
  supersedes: string[];
  ownerAgentId: string;
  revision: number;
  updatedAt: string;
};

export type HandoffEnvelope = {
  id: string;
  routeId: string;
  turnId: string;
  sourceAgentId: string;
  sourceAgentName?: string;
  targetAgentId: string;
  sourceMessageId: string;
  parentMessageId: string;
  reason: 'agent_mention' | 'structured_handoff';
  handoffReason?: string;
  objective: string;
  requestedOutput: string;
  constraints: string[];
  relevantStateIds: string[];
  relevantTaskIds: string[];
  relevantArtifactIds: string[];
  sourceExcerpt: string;
  depth: number;
  createdAt: string;
};

export type ContextReceiptV2 = {
  id: string;
  packetId: string;
  packetHash: string;
  threadId: string;
  runId: string;
  runtimeId: RuntimeId | '';
  agentId: string;
  schemaVersion: 2;
  stateRevision: number;
  cursor: { from: number; to: number };
  deliveryMode: 'native_session' | 'frakio_full' | 'frakio_delta';
  budget: Record<string, unknown>;
  included: Array<{ kind: string; count: number }>;
  excluded: Array<{ kind?: string; id?: string; reason: string }>;
  conflicts: Array<Record<string, unknown>>;
  warnings: Array<{ code: string; message: string }>;
  sourceReceiptIds: string[];
  createdAt: string;
};

export type HermesProjectionState = {
  profileName: string;
  agentId: string;
  agentRevision: string;
  memoryRevision: string;
  contentHash: string;
  files: Record<string, string>;
  status: 'pending' | 'ready' | 'failed';
  error: string;
  generatedAt: string | null;
  updatedAt: string;
};

export type RuntimeModelCompatibility = {
  status: 'ready' | 'partial' | 'unsupported' | 'missing_credentials';
  credentialStatus: 'ready' | 'missing' | 'not_required';
  compatibility: 'direct' | 'bridged' | 'unsupported';
  bridgeId: string;
  harnessApiMode: string;
  upstreamApiMode: string;
  capabilities: Record<string, 'native' | 'bridge' | 'auxiliary' | 'unsupported'>;
  degradations: string[];
  usableModelIds: string[];
  unsupportedModelIds: string[];
  reason: string;
};

export type RuntimeModelCatalogEntry = {
  id: string;
  name: string;
  provider: string;
  defaultModelId: string;
  models: string[];
  compatibility: RuntimeModelCompatibility;
  modelCompatibilities: Record<string, RuntimeModelCompatibility>;
};

export type RuntimeModelCatalog = {
  runtimeId: RuntimeId;
  source: 'frakio-model-center';
  models: RuntimeModelCatalogEntry[];
  usableModelCount?: number;
};

export type RuntimeFeatureFlags = {
  runtimePlatformV2: boolean;
  runtimeSessionLanes: boolean;
  runtimeContextDelta: boolean;
  runtimeSkillProjection: boolean;
  runtimePermissionBroker: boolean;
  runtimeRouterV1: boolean;
  piRuntime: boolean;
  runtimeNeutralWork: boolean;
  collaborationV2?: boolean;
  memoryLedger: boolean;
  externalCliChannels: boolean;
  runtimePackageManager?: boolean;
  runtimeVersionBindings?: boolean;
  managedPiRuntime?: boolean;
  piBridgePool?: boolean;
  piVersionHandoff?: boolean;
};

export type RuntimeBinding = {
  runtimeId: RuntimeId;
  runtimeVersion: string;
  runtimeBuildId: string;
  source: 'bundled' | 'managed' | 'override' | 'native';
  runtimeDir: string;
  executablePath: string;
  packageRoot: string;
  fingerprint: string;
  platform: string;
  arch: string;
  artifactDigest?: string;
  adapterProtocolVersion: number;
  activationRevision: string;
  verificationState: 'verified' | 'incompatible' | 'failed' | 'unverified';
  availability: 'unavailable' | 'discoverable' | 'ready' | 'broken';
  lastVerifiedAt: string | null;
};

export type RuntimeDiscoveryCandidate = {
  runtimeId: RuntimeId;
  path: string;
  realPath: string;
  packageRoot: string;
  version: string;
  platform: string;
  arch: string;
  fingerprint: string;
  compatibility: 'compatible' | 'incompatible';
  detail: string;
};

export type RuntimeModelRoute = {
  runtimeId: RuntimeId;
  providerId: string;
  providerName?: string;
  modelProfileId?: string;
  modelId: string;
  apiMode: 'anthropic_messages' | 'codex_responses' | 'openai_responses' | 'chat_completions' | 'bedrock_converse' | string;
  protocol?: 'anthropic-messages' | 'openai-responses' | 'openai-chat';
  compatibility: 'direct' | 'bridged' | 'unsupported';
  harnessApiMode?: string;
  upstreamApiMode?: string;
  bridgeId?: string;
  capabilities?: Record<string, 'native' | 'bridge' | 'auxiliary' | 'unsupported'>;
  degradations?: string[];
  credentialRevision: string;
  providerCredentialRevision?: string;
  routeRevision: string;
  baseUrl?: string;
  endpoint: string;
  targetUrl?: string;
  authType?: 'api_key' | 'oauth' | 'none';
  contextWindow?: number;
  maxOutputTokens?: number;
  reason: string;
};

export type RuntimeExecutionRealm = {
  id: string;
  revision: string;
  runtimeId: RuntimeId;
  runtimeBuildId: string;
  providerId: string;
  providerCredentialRevision: string;
  agentId: string;
  skillSetRevision: string;
  runtimeConfigRevision: string;
};

export type RuntimePackage = Omit<RuntimeBinding, 'activationRevision'> & {
  installationState: 'available' | 'installing' | 'installed' | 'failed';
  verificationReceipt: Record<string, unknown>;
  metadata: Record<string, unknown>;
  installedAt: string;
  verifiedAt: string | null;
  lastUsedAt: string | null;
  updatedAt: string;
};

export type RuntimeActivation = {
  runtimeId: RuntimeId;
  activeBuildId: string;
  previousBuildId: string;
  activationRevision: string;
  updatedAt: string;
};

export type AgentProfileSnapshot = {
  agentId: string;
  revision: string;
  name: string;
  role: string;
  soul: string;
  scope: string;
  userProfile: string;
  runtimePolicy: AgentRuntimePolicy;
  createdAt: string;
};

export type RuntimeSession = {
  id: string;
  runtimeId: RuntimeId;
  runtimeVersion: string;
  runtimeBuildId: string;
  activationRevision: string;
  threadId: string;
  agentId: string;
  workspaceId: string;
  nativeSessionId: string;
  executionRealmRevision: string;
  modelRouteRevision: string;
  profileRevision: string;
  laneType: 'chat' | 'work_task';
  laneId: string;
  worktreeId: string;
  lifecycleState: 'opening' | 'active' | 'parked' | 'restoring' | 'recovering' | 'stale' | 'closed' | 'failed';
  contextWatermark: string;
  skillSetRevision: string;
  permissionPolicyRevision: string;
  capabilitySnapshot: RuntimeCapabilitySnapshot | Record<string, unknown>;
  resumeStrategy: 'native_resumed' | 'handoff_resumed' | 'new_session' | 'unsupported' | 'failed' | '';
  checkpoint: Record<string, unknown>;
  lastError: string;
  /** @deprecated Use lifecycleState. */
  status: 'active' | 'idle' | 'closed' | 'failed';
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type RuntimeRunStatus =
  | 'queued'
  | 'running'
  | 'interrupting'
  | 'completed'
  | 'failed'
  | 'cancelled'
  /** @deprecated Compatibility with Runtime v2 records written before Host Run Controller. */
  | 'starting'
  /** @deprecated Approval is represented by phase=approval. */
  | 'waiting_approval';

export type RuntimeRunPhase = 'opening' | 'model' | 'tool' | 'compaction' | 'approval';

export type RuntimeRun = {
  id: string;
  sessionId: string;
  runtimeId: RuntimeId;
  runtimeVersion: string;
  runtimeBuildId: string;
  activationRevision: string;
  threadId: string;
  agentId: string;
  turnId: string;
  companyProjectId: string;
  nativeRunId: string;
  nativeTurnId: string;
  lastNativeEventSequence: number;
  executionRealmRevision: string;
  modelRouteRevision: string;
  profileRevision: string;
  modelId: string;
  status: RuntimeRunStatus;
  phase: RuntimeRunPhase;
  stopRequestedAt?: string | null;
  error: string;
  contextWatermarkFrom: string;
  contextWatermarkTo: string;
  skillSetRevision: string;
  permissionPolicyRevision: string;
  permissionCoverage: PermissionCoverage;
  receipt: RunReceipt | Record<string, unknown>;
  startedAt: string;
  completedAt?: string | null;
};

export type RunPresentation = {
  runId: string;
  revision: number;
  lastCursor: number;
  status: RuntimeRunStatus;
  phase: RuntimeRunPhase;
  content: string;
  activityGroups: RunActivityGroup[];
  approval: Record<string, unknown> | null;
  clarification: Record<string, unknown> | null;
  compaction: Record<string, unknown> | null;
  error: string;
  updatedAt: string;
};

export type RuntimeLaunchSpec = {
  runId: string;
  sessionId: string;
  runtimeId: RuntimeId;
  runtimeBinding: RuntimeBinding | null;
  executionRealm: RuntimeExecutionRealm;
  modelRoute: RuntimeModelRoute;
  mcpServers?: Record<string, { type?: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }>;
  cwd: string;
  prompt: string;
  content?: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; attachmentId: string; name: string; mimeType: string; filePath: string; source?: 'native' | 'auxiliary' }
    | { type: 'document'; attachmentId: string; name: string; mimeType: string; filePath: string; source?: 'native' | 'auxiliary' }
    | { type: 'file_reference'; attachmentId: string; name: string; mimeType: string; filePath: string }
  >;
  permissionMode: string;
};

export type CanonicalRuntimeEventEnvelope = {
  runId: string;
  nativeEventKey: string;
  nativeSequence: number;
  event: { type: RuntimeEventType; payload: Record<string, unknown> };
};

export type RuntimeEventType =
  | 'run.accepted'
  | 'run.started'
  | 'session.opening'
  | 'session.parked'
  | 'session.resume_started'
  | 'session.resumed'
  | 'session.resume_failed'
  | 'context.delta_applied'
  | 'context.usage.updated'
  | 'context.compaction.started'
  | 'context.compaction.completed'
  | 'context.compaction.failed'
  | 'session.checkpoint.created'
  | 'session.recovered'
  | 'skill.application_started'
  | 'skill.applied'
  | 'skill.apply_failed'
  | 'permission.coverage_changed'
  | 'message.delta'
  | 'reasoning.summary'
  | 'tool.started'
  | 'tool.updated'
  | 'tool.completed'
  | 'approval.requested'
  | 'approval.resolved'
  | 'artifact.published'
  | 'artifact.conflict'
  | 'run.interrupting'
  | 'run.completed'
  | 'run.failed'
  | 'run.cancelled';

export type RuntimeEvent = {
  id: string;
  cursor: number;
  runId: string;
  sessionId: string;
  runtimeId: RuntimeId;
  runtimeVersion: string;
  runtimeBuildId: string;
  nativeEventKey?: string;
  type: RuntimeEventType;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type ContextCompactionTrigger = 'threshold' | 'model_switch' | 'runtime_switch' | 'overflow' | 'manual';

export type ContextCheckpoint = {
  id: string;
  threadId: string;
  throughCursor: number;
  retainedFromCursor: number;
  summary: string;
  sourceRuntimeId: RuntimeId;
  sourceModelId: string;
  trigger: ContextCompactionTrigger;
  tokensBefore?: number;
  tokensAfterEstimate?: number;
  version: 1;
  createdAt: string;
};

export type RuntimeLane = {
  type: 'chat' | 'work_task';
  id: string;
  worktreeId: string;
};

export type ContextDelta = {
  fromWatermark: string;
  toWatermark: string;
  changed: boolean;
  hash: string;
  sourceIds: string[];
  packet: Record<string, unknown>;
};

export type SkillScope = 'agent' | 'workspace' | 'team';
export type SkillApplicationStatus = 'available' | 'projecting' | 'applied' | 'pending_restart' | 'incompatible' | 'failed';

export type SkillManifest = {
  id: string;
  name: string;
  version: string;
  contentHash: string;
  scope: SkillScope;
  subjectId: string;
  sourceAgentId: string;
  compatibleRuntimeIds: RuntimeId[];
  dependencies: string[];
  permissionIntents: string[];
  entryPath: string;
  createdAt: string;
};

export type SkillApplicationReceipt = {
  id: string;
  skillId: string;
  skillVersion: string;
  runtimeId: RuntimeId;
  agentId: string;
  sessionId: string;
  status: SkillApplicationStatus;
  loadMethod: string;
  error: string;
  appliedAt: string | null;
  updatedAt: string;
};

export type PermissionModeInternal = 'ask_all' | 'risk_based' | 'full_access';
export type PermissionCoverage = 'host_enforced' | 'native_enforced' | 'partial' | 'unobservable' | '';

export type ToolIntent = {
  id: string;
  agentId: string;
  runtimeId: RuntimeId;
  runId: string;
  action: string;
  category: 'read' | 'write' | 'command' | 'network' | 'publish' | 'delete' | 'payment' | 'authorization' | 'other';
  target: string;
  workspaceRoot: string;
  effect: 'observe' | 'research_interaction' | 'persistent_mutation';
  mutating: boolean;
  networked: boolean;
  externalPublish: boolean;
  irreversible: boolean;
  summary: string;
};

export type PermissionDecision = {
  decision: 'allow' | 'ask' | 'deny';
  reason: string;
  source: 'hard_boundary' | 'plan_mode' | 'workspace_policy' | 'agent_policy' | 'user_grant' | 'smart_review' | 'default';
  effect: 'observe' | 'research_interaction' | 'persistent_mutation';
  scope: 'once' | 'run' | 'agent_workspace';
  coverage: PermissionCoverage;
  expiresAt: string | null;
  policyRevision: string;
};

export type RunReceipt = {
  runId: string;
  sessionId: string;
  threadId: string;
  agentId: string;
  runtimeId: RuntimeId;
  runtimeVersion: string;
  runtimeBuildId: string;
  runtimeSource: RuntimeBinding['source'] | '';
  activationRevision: string;
  versionSwitchReason: string;
  modelId: string;
  lane: RuntimeLane;
  worktreePath: string;
  profileRevision: string;
  contextWatermarkFrom: string;
  contextWatermarkTo: string;
  skillSetRevision: string;
  permissionPolicyRevision: string;
  permissionCoverage: PermissionCoverage;
  resumeStrategy: RuntimeSession['resumeStrategy'];
  memoryEntryIds: string[];
  memoryExclusions: Array<{ id: string; reason: string }>;
  skillApplications: Array<Pick<SkillApplicationReceipt, 'skillId' | 'skillVersion' | 'status' | 'loadMethod'>>;
  toolSummary: Record<string, number>;
  status: RuntimeRunStatus;
  error: string;
  startedAt: string;
  completedAt: string | null;
};

export type MemoryEntryStatus = MemoryStatus;

export type MemoryProvenance = {
  runtimeId?: RuntimeId;
  runId?: string;
  threadId?: string;
  source: string;
  createdAt: string;
};

export type MemoryEntry = {
  id: string;
  scope: MemoryScope;
  subjectId: string;
  kind: 'personal_fact' | 'preference' | 'agent_experience' | 'company_fact' | 'company_decision' | 'company_rule' | 'project_fact' | 'project_decision' | 'project_rule' | 'fact';
  fact: string;
  origin: string;
  sourceAgentId: string;
  sourceSessionId: string;
  sourceMessageId: string;
  threadId: string;
  vaultId: string;
  companyId: string;
  projectId: string;
  authority: 'user_confirmed' | 'project_verified' | 'system_recorded' | 'agent_proposed' | 'inferred';
  conflictIds: string[];
  provenance: MemoryProvenance[];
  confidence: number;
  status: MemoryEntryStatus;
  reason?: string;
  statusReason?: string;
  pausedAt?: string | null;
  validFrom: string | null;
  validUntil: string | null;
  supersedesId: string | null;
  createdRevision: string;
  lastRecalledAt: string | null;
  recallCount: number;
  deletedAt: string | null;
  deletionReason: string;
  createdAt: string;
  updatedAt: string;
};

export type CompanyKnowledgeBinding = {
  id: string;
  companyId: string;
  vaultId: string;
  status: 'ready' | 'needs_attention' | 'disabled';
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type CompanyKnowledgeSource = {
  id: string;
  companyId: string;
  vaultId: string;
  scope: 'company' | 'project';
  projectId: string;
  mode: 'read_only';
  status: 'connected' | 'disconnected';
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
};

export type CompanyKnowledgeSnapshot = {
  binding: CompanyKnowledgeBinding;
  vault: {
    id: string;
    name: string;
    path: string;
    kind: 'company';
    status: string;
    documentCount: number;
    lastIndexedAt: string | null;
  };
  stats: { documents: number; memories: number; pendingMemories: number; connectedSources: number };
  memories: MemoryEntry[];
  sources: CompanyKnowledgeSource[];
};

export type BillingUsageEntry = {
  id: string;
  idempotencyKey: string;
  companyId: string;
  runId: string;
  threadId: string;
  workflowId: string;
  taskId: string;
  agentId: string;
  employeeId: string;
  projectId: string;
  goalAllocations: Array<{ goalId: string; weight: number }>;
  providerId: string;
  modelProfileId: string;
  modelId: string;
  currency: string;
  pricingStatus: 'known' | 'partial' | 'unknown';
  pricing: { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; unit: 'million_tokens'; currency: string; capturedAt: string };
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costTotal: number | null;
  estimated: boolean;
  source: string;
  createdAt: string;
  updatedAt: string;
};

export type BillingBudget = {
  id: string;
  companyId: string;
  scopeType: 'company' | 'project' | 'goal' | 'employee';
  scopeId: string;
  period: 'lifetime' | 'monthly';
  currency: string;
  softLimit: number | null;
  hardLimit: number | null;
  hardEnabled: boolean;
  status: 'active' | 'disabled';
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type BillingScopeSummary = {
  scopeType: BillingBudget['scopeType'];
  scopeId: string;
  currency: string;
  spent: number;
  tokenTotal: number;
  usageCount: number;
  unknownPriceCount: number;
  softExceeded: boolean;
  hardExceeded: boolean;
  budget: BillingBudget | null;
};

export type AttachmentKind = 'image' | 'text' | 'document' | 'audio' | 'video' | 'archive';

export type Attachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
  createdAt: string;
  contentUrl: string;
};

export type BrowserAnnotationTarget = 'element' | 'region';

export type BrowserAnnotationRect = {
  x: number;
  y: number;
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
};

export type BrowserAnnotation = {
  id: string;
  threadId: string;
  target: BrowserAnnotationTarget;
  url: string;
  pageTitle: string;
  comment: string;
  selector?: string;
  tagName?: string;
  accessibleName?: string;
  text?: string;
  domExcerpt?: string;
  rect: BrowserAnnotationRect;
  evidenceAttachmentId?: string;
  createdAt: string;
};

export type ReviewComment = {
  id: string;
  threadId: string;
  changeSetId: string;
  filePath: string;
  side: 'old' | 'new';
  line: number;
  hunk?: string;
  comment: string;
  createdAt: string;
};

export type MessageContext = {
  browserAnnotations: BrowserAnnotation[];
  reviewComments: ReviewComment[];
};

export type ConversationSource = {
  id: string;
  kind: 'attachment' | 'link';
  label: string;
  detail: string;
  url?: string;
  attachment?: Attachment;
  messageId: string;
  createdAt?: string;
};

export type RunChangeFile = {
  path: string;
  previousPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'binary';
  additions: number;
  deletions: number;
  binary?: boolean;
  patch?: string;
  truncated?: boolean;
};

export type RunChangeSet = {
  id: string;
  threadId: string;
  runId: string;
  workspaceId: string;
  scope: 'last-turn' | 'uncommitted';
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  fileCount: number;
  additions: number;
  deletions: number;
  files: RunChangeFile[];
  createdAt: string;
  completedAt?: string;
  error?: string;
};

export type ConversationOverview = {
  threadId: string;
  environment: {
    kind: 'local' | 'unbound';
    workspaceName: string;
    workspaceRoot: string;
    gitBranch: string;
    gitAvailable: boolean;
  };
  context?: {
    personal: { enabled: boolean; source: 'thread' | 'workspace' | 'direct'; label: string; name: string };
    project: { name: string; ruleCount: number } | null;
  };
  plan: { title: string; status: string; taskCount: number } | null;
  sources: ConversationSource[];
  artifacts: Array<{ id: string; name: string; kind: string; path?: string; updatedAt?: string }>;
  lastChangeSet: RunChangeSet | null;
};

export type CollaborationMode = 'default' | 'plan' | 'collaboration';

export type PlanSessionStatus =
  | 'drafting'
  | 'waiting_input'
  | 'waiting_approval'
  | 'approved'
  | 'executing'
  | 'completed'
  | 'cancelled'
  | 'failed';

export type PlanOption = {
  label: string;
  description: string;
  recommended: boolean;
};

export type PlanQuestion = {
  id: string;
  header: string;
  question: string;
  options: PlanOption[];
};

export type PlanQuestionAnswer = {
  selectedLabel?: string;
  note?: string;
};

export type PlanQuestionBatch = {
  id: string;
  questions: PlanQuestion[];
  answers: Record<string, PlanQuestionAnswer>;
  status: 'pending' | 'resolved' | 'cancelled' | 'auto_resolved';
  autoResolutionMs?: number;
  createdAt: string;
  resolvedAt?: string;
};

export type PlanStep = {
  key: string;
  title: string;
  displayTitle: string;
  description: string;
  files: string[];
  assigneeAgentId?: string;
  expectedResult: string;
  dependsOnKeys: string[];
};

export type PlanDraft = {
  revision: number;
  title: string;
  displayTitle: string;
  summary: string;
  steps: PlanStep[];
  tests: string[];
  assumptions: string[];
  submittedByRunId: string;
  createdAt: string;
};

export type PlanSession = {
  id: string;
  readOnly?: boolean;
  purpose?: 'plan' | 'collaboration';
  targetExecutionMode: 'chat' | 'work' | 'collaboration';
  postApprovalIntent?: 'collaboration';
  workflowId?: string;
  authorAgentId: string;
  status: PlanSessionStatus;
  currentRevision: number;
  drafts: PlanDraft[];
  questions: PlanQuestionBatch[];
  sourceRunId?: string;
  executionRunId?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
};

export type ComposerMessageIntent = 'chat' | 'collaboration';

export type RunActivityKind = 'read' | 'search' | 'edit' | 'write' | 'command' | 'web' | 'skill' | 'collaboration' | 'other';
export type RunActivityStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export type RunActivityItem = {
  id: string;
  kind: RunActivityKind;
  status: RunActivityStatus;
  toolName: string;
  displayName?: string;
  intent?: string;
  activeLabel: string;
  completedLabel: string;
  target: string;
  durationMs: number;
  resultPreview: string;
  createdAt: string;
  updatedAt: string;
};

export type RunActivityGroup = {
  id: string;
  contentOffset: number;
  status: RunActivityStatus;
  summary: string;
  items: RunActivityItem[];
  createdAt: string;
  updatedAt: string;
};

export type RunTranscript = {
  runId: string;
  turnId: string;
  messageId: string;
  agentId: string;
  status: RunActivityStatus;
  groups: RunActivityGroup[];
  partialContent?: string;
  createdAt: string;
  updatedAt: string;
};

export type HermesMentionRouteStatus = 'pending' | 'starting' | 'running' | 'completed' | 'failed';

export type HermesMentionRoute = {
  id: string;
  edge: string;
  sourceAgentId: string;
  sourceAgentName: string;
  sourceMessageId: string;
  targetAgentId: string;
  targetAgentName: string;
  mentionDepth: number;
  text: string;
  reason?: 'agent_mention' | 'structured_handoff';
  handoff?: HandoffEnvelope;
  status: HermesMentionRouteStatus;
  runId: string;
  error: string;
  createdAt: string;
  updatedAt: string;
};

export type HermesAgentTurn = {
  turnId: string;
  maxMentionDepth: number | 'unlimited';
  depth: number;
  routedEdges: string[];
  routes: HermesMentionRoute[];
  activeRuns: Record<string, {
    runId: string;
    sessionId: string;
    agentId: string;
    agentName: string;
    mentionDepth: number;
    parentMessageId: string;
    status: 'starting' | 'running' | 'completed' | 'failed' | 'cancelled';
  }>;
  totalRoutedRuns: number;
  status: 'running' | 'routing' | 'completed' | 'completed_with_errors' | 'failed' | 'cancelled';
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
};

export type HermesTurnEvent = {
  event: string;
  cursor: number;
  timestamp: number;
  threadId: string;
  turnId: string;
  runId?: string;
  sessionId?: string;
  agentId?: string;
  agentName?: string;
  mentionDepth?: number;
  parentMessageId?: string;
  delta?: string;
  output?: string;
  error?: string;
  route?: HermesMentionRoute;
  thread?: unknown;
  [key: string]: unknown;
};

export type HermesNetworkCapabilityStatus = {
  enabled: boolean;
  ready: boolean;
  provider?: string | null;
  source?: 'configured' | 'automatic' | 'free' | 'unconfigured';
  chromiumReady?: boolean;
  detail:
    | 'ready'
    | 'free_provider_ready'
    | 'tool_disabled'
    | 'provider_not_configured'
    | 'provider_unavailable'
    | 'provider_probe_failed'
    | 'browser_cli_missing'
    | 'chromium_missing';
};

export type AutonomyMode = 'fully_autonomous' | 'tiered' | 'all_review';

export type ManagementMode = 'managed' | 'read_only';

export type VaultConfig = {
  type: 'personal' | 'project';
  version: 2;
  indexVersion: number;
  managementMode: ManagementMode;
  autonomy: AutonomyMode;
  onboardingStatus: 'ready' | 'needs_upgrade_confirmation' | string;
  trustedRulePaths: string[];
  maintenanceRulePaths: string[];
  writableRoots: string[];
  immutableRoots: string[];
  tagTaxonomy: string[];
  templateId: string;
  maintenanceModel: { profile: string; fallback: string };
  curatorPresentation: { displayName: string; avatarAssetPath: string };
  curatorExecution: { mode: 'auto' | 'explicit_model' | 'follow_agent'; provider: string; model: string; timeout: number; source: string };
  curatorReferenceAgentId: string;
  search: { engine: 'fts5' | string; confidenceThreshold: number };
  updatedAt: string;
};

export type KnowledgeSource = {
  id: string;
  vaultId: string;
  kind: 'url' | 'web' | 'file' | 'text' | 'markdown' | 'pdf' | 'conversation' | 'asset' | string;
  title: string;
  origin: string;
  relativePath: string;
  contentHash: string;
  status: 'pending' | 'accepted' | 'rejected' | 'duplicate' | 'drifted';
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  acceptedAt: string | null;
};

export type KnowledgeJob = {
  id: string;
  vaultId: string;
  triggerKey: string;
  kind: 'ingest' | 'query' | 'lint' | 'maintenance' | string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  attempts: number;
  modelSnapshot: Record<string, unknown>;
  input: Record<string, unknown>;
  result: Record<string, unknown>;
  error: string;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type KnowledgeOperationFile = {
  operationId: string;
  relativePath: string;
  action: 'write' | 'delete';
  baseHash: string;
  beforeHash: string;
  afterHash: string;
  beforeContent: string | null;
  afterContent: string | null;
  metadata: Record<string, unknown>;
};

export type KnowledgeOperation = {
  id: string;
  vaultId: string;
  jobId: string;
  kind: 'change_set' | 'rule_change' | 'rollback' | string;
  status: 'proposed' | 'awaiting_review' | 'published' | 'rejected' | 'conflict';
  summary: string;
  risk: string;
  requiresReview: boolean;
  actor: Record<string, unknown>;
  metadata: Record<string, unknown>;
  files: KnowledgeOperationFile[];
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  rejectedAt: string | null;
  rolledBackAt: string | null;
};

export type KnowledgeIssue = {
  id: string;
  vaultId: string;
  code: 'broken_link' | 'orphan' | 'index_missing' | 'frontmatter' | 'illegal_tag' | 'low_confidence' | 'contradiction' | 'source_drift' | 'oversized' | string;
  severity: 'error' | 'warning' | 'info';
  relativePath: string;
  message: string;
  metadata: Record<string, unknown>;
  status: 'open' | 'resolved' | 'ignored';
  createdAt: string;
  updatedAt: string;
};

export type RuleChangeProposal = {
  summary: string;
  changes: Array<{ relativePath: string; action?: 'write' | 'delete'; content?: string; baseHash?: string }>;
  reason?: string;
  actor?: Record<string, unknown>;
};

export type VaultDetail = {
  vault: {
    id: string;
    name: string;
    path: string;
    kind: 'personal' | 'project';
    managementMode: ManagementMode;
    autonomy: AutonomyMode;
    onboardingStatus: string;
  };
  config: VaultConfig;
  curator?: {
    actorId: 'frakio-knowledge-curator';
    displayName: string;
    avatarUrl: string;
    runtime: 'hermes';
    modelLabel: string;
    modelSource: 'vault_model' | 'reference_agent' | 'global_curator' | 'default_agent';
    referenceAgentId: string;
    referenceAgentName: string;
  };
  stats: { documents: number; sources: number; pending: number; issues: number };
  recentOperations: KnowledgeOperation[];
  recentJobs: KnowledgeJob[];
  sources: KnowledgeSource[];
  issues: KnowledgeIssue[];
};

export type HermesNetworkStatus = {
  profile: string;
  onlineReadReady: boolean;
  search: HermesNetworkCapabilityStatus;
  extract: HermesNetworkCapabilityStatus;
  browser: HermesNetworkCapabilityStatus;
  checkedAt: string;
  configurationRevision?: string;
  verificationState?: 'verified';
};

export type FrakioNetworkCapabilityStatus = {
  ready: boolean;
  provider: string;
  detail: string;
  latencyMs: number;
  checkedAt: string;
  channels?: Array<{ id: string; backend: string }>;
};

export type FrakioToolCapabilities = {
  onlineReadReady: boolean;
  weather: FrakioNetworkCapabilityStatus;
  webSearch: FrakioNetworkCapabilityStatus;
  webRead: FrakioNetworkCapabilityStatus;
  platformSearch: FrakioNetworkCapabilityStatus;
  desktopBrowser?: FrakioNetworkCapabilityStatus;
  features?: { frakioNetworkRuntime: boolean; frakioBrowserRuntime: boolean; frakioBrowserVisuals: boolean };
  checkedAt: string;
};

export type CollaborationWorkflowStatus = 'draft' | 'pending_confirmation' | 'active' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'archived';
export type CollaborationTaskStatus = 'pending_confirmation' | 'ready' | 'waiting_dependency' | 'running' | 'waiting_input' | 'review' | 'completed' | 'failed' | 'paused' | 'cancelled';
export type CollaborationTaskActivityPhase = 'queued' | 'waiting_dependency' | 'running' | 'waiting_input' | 'completed' | 'failed' | 'paused' | 'cancelled';
export type CollaborationRunStatus = 'queued' | 'starting' | 'running' | 'parked' | 'ended' | 'failed' | 'aborted';
export type CollaborationInterventionStatus = 'queued' | 'delivered' | 'injected' | 'deferred_to_next_run' | 'consumed' | 'cancelled';
export type WorkflowProposalStatus = 'draft' | 'pending_confirmation' | 'confirmed' | 'cancelled' | 'failed';

export type WorkflowProposal = {
  id: string;
  conversationId: string;
  workflowId?: string | null;
  sourcePlanId?: string | null;
  proposalMessageId?: string | null;
  revision: number;
  purpose: 'collaboration';
  status: WorkflowProposalStatus;
  title: string;
  summary: string;
  content: PlanDraft | Record<string, unknown>;
  confirmedBy?: string | null;
  confirmedAt?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CollaborationWorkflowControl = {
  operationId: string;
  idempotencyKey: string;
  action: 'pause' | 'resume' | 'cancel' | '';
  state: 'idle' | 'pausing' | 'paused' | 'resuming' | 'cancelling' | 'cancelled' | 'pause_failed';
  affectedTaskIds: string[];
  stoppedRuns: number;
  pendingRunIds: string[];
  deferredRunIds: string[];
  blockedTasks: number;
  preservedWaitingTasks: number;
  failedTaskIds: string[];
  heldInterventionCount: number;
  startedAt: string | null;
  completedAt: string | null;
  error: string;
};

export type CollaborationEventType =
  | 'task.created'
  | 'task.started'
  | 'task.waiting'
  | 'task.resumed'
  | 'task.review'
  | 'task.completed'
  | 'task.failed'
  | 'task.cancelled'
  | 'dependency.created'
  | 'dependency.satisfied'
  | 'artifact.published'
  | 'escalation.started'
  | 'escalation.resolved'
  | 'human.required'
  | 'intervention.sent'
  | 'workflow.created'
  | 'workflow.completed'
  | 'workflow.failed'
  | 'workflow.finalization_requested'
  | 'workflow.finalization_started'
  | 'workflow.delivery_ready'
  | 'workflow.finalization_failed'
  | 'workflow.pause_started'
  | 'workflow.paused'
  | 'workflow.pause_failed'
  | 'workflow.resume_started'
  | 'workflow.resumed'
  | 'workflow.cancelled'
  | 'workflow.archived'
  | 'mode.changed'
  | 'plan.published'
  | 'plan.revised'
  | 'capability.blocked';

export type CollaborationWorkflow = {
  id: string;
  companyProjectId?: string;
  name: string;
  boardSlug: string;
  nativeOnly?: boolean;
  status: CollaborationWorkflowStatus;
  coordinatorAgentId: string;
  fallbackDecisionAgentId: string;
  rootTaskIds: string[];
  currentRootTaskId?: string;
  approvedPlanId?: string;
  approvedPlanRevision?: number;
  planRevision?: number;
  plan?: {
    revision: number;
    goal?: string;
    summary?: string;
    tasks: Array<{ key: string; taskId?: string; title: string; description?: string; assigneeAgentId: string; expectedResult?: string; dependsOnKeys: string[]; cancelled?: boolean }>;
    publishedAt?: string;
  } | null;
  control?: CollaborationWorkflowControl;
  finalization?: {
    state: 'idle' | 'requested' | 'running' | 'delivered' | 'failed';
    requestedAt?: string | null;
    startedAt?: string | null;
    deliveredAt?: string | null;
    failedAt?: string | null;
    deliveryMessageId?: string;
    runId?: string;
    error?: string;
  };
  finalDelivery?: {
    status: 'pending' | 'ready' | 'failed';
    summary: string;
    content: string;
    coordinatorAgentId: string;
    sourceTaskIds: string[];
    runId: string;
    messageId?: string;
    createdAt?: string | null;
    error?: string;
  };
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
  pausedAt?: string | null;
  cancelledAt?: string | null;
  archivedAt?: string | null;
  conversationId?: string;
  activePlanRevisionId?: string | null;
};

export type CollaborationTask = {
  id: string;
  workflowId: string;
  companyProjectId?: string;
  assigneeAgentId?: string | null;
  status: CollaborationTaskStatus;
  activity?: {
    phase: CollaborationTaskActivityPhase;
    revision: number;
    kind?: RunActivityKind;
    displayName?: string;
    target?: string;
    upstreamAgentNames?: string[];
    changedAt: string;
    waitingSince?: string;
    sourceEventId?: string;
    runId?: string;
  };
  acceptanceState?: 'pending' | 'accepted' | 'rejected';
  leaseToken?: string;
  leaseExpiresAt?: string | null;
};

export type CollaborationIntervention = {
  id: string;
  workflowId: string;
  taskId?: string;
  targetAgentId?: string;
  status: CollaborationInterventionStatus;
  message: string;
  idempotencyKey?: string;
};

export type CollaborationEvent = {
  id: string;
  cursor: number;
  type: CollaborationEventType;
  workflowId: string;
  taskId?: string;
  actorAgentId?: string;
  title: string;
  detail?: string;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type ReleaseAsset = {
  name?: string;
  browser_download_url?: string;
  size?: number;
};

export type AppUpdateStatus = {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  channel: 'beta' | 'stable';
  repositoryUrl: string;
  releaseUrl: string;
  notes?: string;
  publishedAt?: string;
  asset?: ReleaseAsset | null;
  checksumAsset?: ReleaseAsset | null;
  installMode: 'desktop-release' | 'source';
  error?: string;
};

export type RuntimePlatform = 'mac-arm64' | 'mac-x64' | 'win-arm64' | 'win-x64' | 'linux-arm64' | 'linux-x64';
