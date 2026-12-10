/**
 * Shared types and contract for Vectra Command Center modular tool integrations.
 * Zero external runtime dependencies (Node.js 22+ built-ins only).
 */

export type IntegrationTool = 'antigravity' | 'hermes' | 'opencode';

export type IntegrationSessionStatus =
  | 'working'
  | 'waiting'
  | 'idle'
  | 'done'
  | 'error'
  | 'offline';

export interface IntegrationActivity {
  id: string;
  at: number;
  kind: string;
  text: string;
  detail?: string;
  error?: boolean;
}

export interface IntegrationSession {
  id: string;
  tool: IntegrationTool;
  externalId: string;
  title?: string;
  cwd: string;
  status: IntegrationSessionStatus;
  parentSessionId?: string;
  subagentIds?: string[];
  model?: string;
  /** True only when Vectra can actively send instructions or stop this session. */
  controllable: boolean;
  /** Explains why a session is read-only when controllable is false. */
  controlReason?: string;
  startedAt: number;
  lastEventAt: number;
  lastError?: string;
  resultSummary?: string;
  generatedFiles?: string[];
  activities: IntegrationActivity[];
}

export interface InstallationStatus {
  installed: boolean;
  version?: string;
  binaryPath?: string;
  configPath?: string;
  dataPath?: string;
  details?: string;
}

export interface AvailabilityStatus {
  available: boolean;
  mode: 'live' | 'passive' | 'offline';
  reason?: string;
  checkedAt: number;
}

export interface ToolCapabilities {
  canObserveSessions: boolean;
  canObserveSubagents: boolean;
  canSpawnSession: boolean;
  canSendInstruction: boolean;
  canApprovePermissions: boolean;
  canStopExecution: boolean;
  limitations: string[];
}

export interface IntegrationLogEvent {
  at: number;
  tool: IntegrationTool;
  level: 'info' | 'warn' | 'error';
  event: string;
  message: string;
  sessionId?: string;
}

export interface SpawnSessionRequest {
  cwd: string;
  prompt: string;
  model?: string;
}

export type SpawnSessionResult =
  | { ok: true; sessionId: string; pid?: number }
  | { ok: false; error: string };

export type ControlActionResult =
  | { ok: true }
  | { ok: false; error: string; unsupported?: boolean };

export interface ToolStatusSnapshot {
  tool: IntegrationTool;
  displayName: string;
  installation: InstallationStatus;
  availability: AvailabilityStatus;
  capabilities: ToolCapabilities;
  activeSessions: number;
  controllableSessions: number;
  recentEvents: IntegrationLogEvent[];
}

export interface ToolAdapter {
  readonly tool: IntegrationTool;
  readonly displayName: string;
  detectInstallation(): Promise<InstallationStatus>;
  checkAvailability(): Promise<AvailabilityStatus>;
  getCapabilities(): ToolCapabilities;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  reconnect(): Promise<void>;
  readActivity(): Promise<IntegrationSession[]>;
  identifySessions(): Promise<IntegrationSession[]>;
  spawnSession(opts: SpawnSessionRequest): Promise<SpawnSessionResult>;
  sendInstruction(sessionId: string, prompt: string): Promise<ControlActionResult>;
  stopExecution(sessionId: string): Promise<ControlActionResult>;
  getEvents(limit?: number): IntegrationLogEvent[];
}
