export interface EvidenceRef { run_id: string; kind: 'metrics' | 'execution' | 'logs' | 'source'; artifact: string; sha256: string; captured_at: string; }
export interface Project { id: string; name: string; root_at_creation: string; created_at: string; }
export type RunStatus = 'proposed' | 'approved' | 'active' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type JobStatus = 'queued' | 'starting' | 'running' | 'exited' | 'failed' | 'terminated' | 'unreconciled';
export type IngestionStatus = 'pending' | 'complete' | 'error' | 'not_available';
export type StudyMode = 'interactive' | 'autonomous';
export type StudyStatus = 'active' | 'paused_awaiting_approval' | 'completed' | 'stopped';
export type SplitRole = 'validation' | 'holdout' | 'test';
export interface Protocol { dataset: string | null; split: string | null; evaluation: string | null; }
export interface RunSpec {
  name: string; command: string[]; metric: string; direction: 'maximize' | 'minimize';
  protocol: Protocol; seed?: number; baseline_run_id?: string; parent_run_id?: string;
  eval_command?: string[];
  split_digest?: string; split_role?: SplitRole;
  metrics_file?: string;
  source_files?: string[]; artifacts?: string[]; timeout_seconds: number;
}
export interface Provenance {
  source_digest: string; files: string[]; git_commit: string | null; git_dirty: boolean | null;
  platform: string; captured_at: string;
}
export interface WatchdogConfig {
  heartbeat_interval_ms?: number;       // 2000-5000ms default 2500ms
  startup_grace_sec?: number;           // default 60s before GPU/CPU idle checks
  idle_window_sec?: number;             // default 180s (180-300s) sustained idle window
  nan_inf_enabled?: boolean;            // default true
  oom_enabled?: boolean;                // default true
  divergence_enabled?: boolean;         // default true
  flatline_steps?: number;              // default 12 consecutive flat steps
  enable_baseline_pruning?: boolean;    // opt-in 25% baseline pruning (default false)
  prune_after_fraction?: number;        // default 0.25
  prune_margin_fraction?: number;       // default 0.25
  baseline_prune_align?: 'step' | 'wall_time'; // default 'step'
  asha_rungs?: number[];                // opt-in wall-time budget fractions e.g. [0.25, 0.5]
}
export interface SandboxConfig {
  mode?: 'auto' | 'required' | 'off';   // default 'auto' for autonomous studies
  allow_network?: boolean;              // default false (--unshare-net)
  memory_max?: string;                  // e.g. '16G' (systemd-run cgroups v2)
  cpu_quota?: string;                   // e.g. '800%'
  tasks_max?: number;                   // default 512
}
export interface SandboxExecutionInfo {
  requested_mode: 'auto' | 'required' | 'off';
  effective_mode: 'bwrap+systemd' | 'bwrap' | 'systemd' | 'none';
  network_isolated: boolean;
  cgroups_applied: boolean;
  fallback_reason?: string | null;
}
export interface ErrorSliceEntry {
  slice: string;
  metric: string;
  value: number;
  count: number;
  worst_examples?: string[];
}
export interface ErrorSlicesSummary {
  schema_version: 1;
  slices: ErrorSliceEntry[];
  worst_slices: ErrorSliceEntry[];
  source_path: string;
}
export interface RunSummaryMetrics {
  primary_final: number | null;
  primary_best: number | null;
  wall_time_sec: number | null;
}
export interface WatchdogTrigger {
  tier: 1 | 2;
  code: 'nan_inf' | 'cuda_oom' | 'gpu_cpu_idle' | 'wall_time' | 'divergence' | 'flatline' | 'study_wall_time' | 'baseline_pruned';
  reason: string;
  triggered_at: string;
  evidence?: Record<string, unknown>;
}
export interface TelemetrySummary {
  samples: number;
  peak_vram_mib: number | null;
  total_vram_mib: number | null;
  mean_gpu_util_pct: number | null;
  last_gpu_util_pct: number | null;
  steps_per_sec: number | null;
  wall_time_sec: number | null;
  captured_at: string;
}
export interface RunDiagnostics {
  schema_version: 1;
  run_id: string;
  generated_at: string;
  loss_metric: string | null;
  loss_slope_overall: number | null;
  loss_slope_early: number | null;
  loss_slope_late: number | null;
  primary_metric?: string | null;
  primary_metric_slope_overall?: number | null;
  primary_metric_slope_early?: number | null;
  primary_metric_slope_late?: number | null;
  train_val_gap: number | null;
  train_val_relative_gap?: number | null;
  total_steps: number;
  steps_per_sec: number | null;
  wall_time_sec: number | null;
  peak_vram_mib: number | null;
  mean_gpu_util_pct: number | null;
  watchdog_trigger: WatchdogTrigger | null;
  error_slices?: ErrorSlicesSummary | null;
  flags: string[];
}
export interface AutonomousStudyConfig {
  command_template: string[];
  eval_command_template?: string[];
  metric?: string;
  direction?: 'maximize' | 'minimize';
  protocol?: Protocol;
  immutable_paths: string[];
  mutable_paths: string[];
  immutable_digest: string;
  allowed_output_paths?: string[];
  symlink_caches?: Record<string, string>;
  max_runs: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  promote_after_seeds?: number;
  promote_require_ci?: boolean;
  keep_top_k?: number;
  auto_prune?: boolean;
  auto_promote?: boolean;
  warn_eval_peeks?: number;
  max_concurrent_runs?: number;
  sandbox?: SandboxConfig;
  sinks?: string[];
  watchdogs?: WatchdogConfig;
  approved_at: string | null;
  approval_digest: string | null;
}
export interface UnlockProposal {
  id: string;
  patch_path: string;
  patch_sha256: string;
  reason: string;
  proposed_at: string;
  proposed_by: string;
}
export interface Study {
  id: string; title: string; hypothesis: string; created_at: string;
  mode?: StudyMode;
  status?: StudyStatus;
  protocol_epoch?: number;
  base_ref?: string | null;
  root_run_id?: string | null;
  adopted_baseline_run_id?: string | null;
  baseline_run_ids?: string[] | null;
  config?: AutonomousStudyConfig | null;
  pending_unlock?: UnlockProposal | null;
}
export interface DiffStats {
  lines_added: number;
  lines_removed: number;
  files_changed: number;
  patch_path?: string;
}
export interface Run {
  id: string; study_id: string; kind: 'managed' | 'imported'; spec: RunSpec; provenance: Provenance | null;
  status: RunStatus; ingestion: IngestionStatus; ingestion_error: string | null;
  approval_digest: string | null; approved_at: string | null; created_at: string;
  parent_run_id?: string | null;
  worktree_branch?: string | null;
  worktree_path?: string | null;
  protocol_epoch?: number;
  diff_stats?: DiffStats | null;
  summary_metrics?: RunSummaryMetrics | null;
  diagnostics?: RunDiagnostics | null;
  metrics_evidence?: EvidenceRef;
  capture?: ArtifactCapture;
  capture_error?: string | null;
  import_source?: { uri: string; run_id: string; captured_at: string; previous_snapshot_id?: string; artifact_uri?: string };
  mlflow: { uri: string; run_id: string } | null; mlflow_error: string | null;
  sink_status?: Record<string, { status: 'pending' | 'synced' | 'error'; updated_at: string; error?: string | null }>;
}
export interface EvalPeek {
  split_key: string;
  dataset_version: string;
  split_digest: string;
  split_role: SplitRole;
  peek_count: number;
  first_peeked_at: string;
  last_peeked_at: string;
  run_ids: string[];
}
export interface ProcessIdentity { pid: number; start: string; boot: string; }
export interface Job {
  id: string; run_id: string; status: JobStatus; worker: ProcessIdentity | null; child: ProcessIdentity | null;
  created_at: string; started_at: string | null; finished_at: string | null; heartbeat_at: string | null;
  exit_code: number | null; signal: string | null; reason: string | null; cancel_requested: boolean;
  telemetry?: TelemetrySummary | null;
  watchdog_trigger?: WatchdogTrigger | null;
  backend?: 'local' | 'ssh';
  node_id?: string | null;
  device_ids?: string[] | null;
  sandbox?: SandboxExecutionInfo | null;
  lease?: { owner: string; expires_at: string } | null;
}
export interface MetricPoint { name: string; value: number; step: number; timestamp?: number; }
export interface MetricsDocument { schema_version: 1; metrics: MetricPoint[]; }
export type MemoryKind = 'context' | 'observation' | 'hypothesis' | 'finding' | 'decision' | 'correction' | 'question';
/** Legacy v0.5 record shape retained solely for one-time state.sqlite -> research/legacy export. */
export interface Memory {
  id: string; kind: MemoryKind; claim: string; run_ids: string[]; limitations: string; author: string;
  evidence?: EvidenceRef[];
  status: 'current' | 'tentative' | 'superseded'; superseded_by: string | null; created_at: string;
}

export const artifactLimits = { files: 32, fileBytes: 64 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 };

export interface CapturedFile { path: string; role: 'specification' | 'log' | 'source' | 'output' | 'metrics' | 'environment'; size_bytes: number; sha256: string; captured_path: string; }
export interface ArtifactCapture { manifest: string; sha256: string; captured_at: string; status: 'complete' | 'error'; errors: string[]; }
export interface CaptureManifest { schema_version: 1; run_id: string; captured_at: string; content_digest: string; command: string[]; protocol: Protocol; source: Provenance | null; environment: Record<string, unknown>; files: CapturedFile[]; errors: string[]; }
