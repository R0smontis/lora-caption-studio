import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { TaskWorkspace, useJobFilters } from "./components/TaskWorkspace";
export { searchJobs, sortJobs } from "./components/TaskWorkspace";
import studioIcon from "../src-tauri/icons/128x128.png";
import {
  Activity, BarChart3, Cpu, CheckCircle2, ChevronRight, CircleAlert, Clock3, Copy,
  FilePlus2, FolderOpen, History, ImagePlus, KeyRound, Layers3, Moon, Play,
  Plus, RefreshCcw, RotateCcw, Save, Settings2, Shuffle, SlidersHorizontal, Sparkles, Square, Sun, Monitor,
  Trash2, WandSparkles, Zap, ShieldCheck
} from "lucide-react";
import { ApiModelSelector } from "./components/ApiModelSelector";
import { BatchEditDialog } from "./components/BatchEditDialog";
import { ConnectionsView } from "./components/ConnectionsView";
import { DetailDrawer } from "./components/DetailDrawer";
import { ImageLightbox } from "./components/ImageLightbox";
import { LocalModelPicker } from "./components/LocalModelPicker";
import { ChannelsEditor } from "./components/ChannelsEditor";
import { PostprocessView } from "./components/PostprocessView";
import { backend } from "./lib/backend";
import { createRevisionPreset, createTagPreset } from "./lib/defaults";
import { BUILTIN_RULE_INFO } from "./lib/refusal";
import { buildThinkingRequestParams, detectThinkingFamily, type ThinkingMode } from "./lib/thinking";
import type {
  ApiChannel, ApiConnection, ApiKeyRuntimeState, ApiSelectionSnapshot, CaptionEditBatch,
  CaptionVersion, EditBatchRecord, HistoricalStats, ImageJob, JobKind, KeyRuntimeEvent,
  LocalModelEvent, LocalModelState, LogEntry, RefusalRule, RevisionPreset, StatsBreakdown,
  StatsGroupBy, TagPreset, TaskEvent, UndoBatchResult,
} from "./types";

const AnimaTrainingDesigner = lazy(() => import("./components/AnimaTrainingDesigner").then(module => ({ default: module.AnimaTrainingDesigner })));
const SampleView = lazy(() => import("./components/SampleView").then(module => ({ default: module.SampleView })));

type Theme = "system" | "light" | "dark";
type View = "tasks" | "sample" | "connections" | "history" | "stats" | "postprocess" | "anima";

function isTauri() {
  return "__TAURI_INTERNALS__" in window;
}

function nowTime() {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3 });
}

function buildSnapshot(preset: TagPreset | RevisionPreset, connections: ApiConnection[]): ApiSelectionSnapshot {
  const connection = connections.find((item) => item.id === preset.connectionId);
  return {
    connectionId: preset.connectionId,
    connectionName: connection?.name ?? "",
    connectionIds: [preset.connectionId, ...(preset.connectionIds ?? [])].filter((id, index, all) => id && all.indexOf(id) === index),
    channels: effectiveChannels(preset).filter((c) => c.connectionId.trim() && c.modelId.trim()),
    modelId: preset.modelId,
    localThreshold: preset.localThreshold,
    localMaxTags: preset.localMaxTags,
    localKeepUnderscores: preset.localKeepUnderscores,
    systemPrompt: preset.systemPrompt,
    temperature: preset.temperature,
    maxTokens: preset.maxTokens,
    refusalRules: preset.refusalRules,
    timeoutSeconds: preset.timeoutSeconds,
    totalConcurrency: preset.totalConcurrency,
    perKeyConcurrency: preset.perKeyConcurrency,
    requestParams: preset.requestParams,
    advancedModel: preset.advancedModel,
  };
}

export function applyApiRetryTarget(
  snapshot: ApiSelectionSnapshot,
  connections: ApiConnection[],
  target: { connectionId?: string; modelId?: string },
): ApiSelectionSnapshot {
  const connectionId = target.connectionId ?? snapshot.connectionId;
  const modelId = target.modelId ?? snapshot.modelId;
  return {
    ...snapshot,
    connectionId,
    connectionName: connections.find((item) => item.id === connectionId)?.name ?? snapshot.connectionName,
    connectionIds: [connectionId],
    channels: [{ connectionId, modelId }],
    modelId,
    localModelId: undefined,
  };
}

export function shouldHandleMainTaskEvent(event: TaskEvent): boolean {
  return event.scope !== "ai_sample";
}

const TERMINAL_JOB_STATUSES = new Set<ImageJob["status"]>([
  "succeeded", "revised", "no_response", "refused", "failed", "skipped", "cancelled",
]);

/**
 * 合并后端任务事件。条目完成一次处理（无论成功、拒绝、失败、跳过或取消）后
 * 自动取消选择；pending/running 期间保持用户当前选择，避免任务刚启动就失去范围提示。
 */
export function mergeTaskJobUpdate(current: ImageJob, incoming: ImageJob): ImageJob {
  const revised = incoming.status === "revised";
  return {
    ...current,
    ...incoming,
    id: current.id,
    thumbnail: incoming.thumbnail ?? current.thumbnail,
    selected: TERMINAL_JOB_STATUSES.has(incoming.status) ? false : current.selected,
    reviewed: revised ? true : current.reviewed,
    revisionCount: revised ? (current.revisionCount ?? 0) + 1 : current.revisionCount,
  };
}

/** 批量恢复目标：同路径多版本只保留选中版本中最新（id 最大）的一个，按 id 升序恢复。 */
export function dedupeRestoreTargets(picked: CaptionVersion[]): CaptionVersion[] {
  const byPath = new Map<string, CaptionVersion>();
  for (const version of picked) {
    const current = byPath.get(version.captionPath);
    if (!current || version.id > current.id) byPath.set(version.captionPath, version);
  }
  return [...byPath.values()].sort((a, b) => a.id - b.id);
}

/** 渠道列表：显式配置优先；未配置时从主连接派生（兼容旧预设）。 */
export function effectiveChannels(preset: TagPreset | RevisionPreset): ApiChannel[] {
  if (preset.channels && preset.channels.length > 0) return preset.channels;
  if (preset.connectionId) return [{ connectionId: preset.connectionId, modelId: preset.modelId }];
  return [];
}

/** 复核候选：默认跳过已复核；勾选"重新复核已复核"时全部参与。 */
export function revisionCandidates(jobs: ImageJob[], reviewAgain: boolean): ImageJob[] {
  return jobs.filter((job) => job.caption.trim() && (reviewAgain || !job.reviewed));
}

function App() {
  const [connections, setConnections] = useState<ApiConnection[]>([]);
  const [tagPresets, setTagPresets] = useState<TagPreset[]>([]);
  const [revisionPresets, setRevisionPresets] = useState<RevisionPreset[]>([]);
  const [tagPreset, setTagPreset] = useState<TagPreset>(createTagPreset);
  const [revisionPreset, setRevisionPreset] = useState<RevisionPreset>(createRevisionPreset);
  const [mode, setMode] = useState<JobKind>("caption");
  const [view, setView] = useState<View>("tasks");
  const [jobs, setJobs] = useState<ImageJob[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [recursive, setRecursive] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [reviewAgain, setReviewAgain] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [batchId, setBatchId] = useState("");
  const [starting, setStarting] = useState(false);
  const batch = useRef<{ id: string; mode: JobKind } | null>(null);
  const [checkpoint, setCheckpoint] = useState<string>();
  const [training, setTraining] = useState(false);
  const [trainingPage, setTrainingPage] = useState(0);
  const mainRef = useRef<HTMLElement>(null);
  useEffect(() => { if (mainRef.current) mainRef.current.scrollTop = 0; }, [view]);
  function openTraining(useJobs = false) {
    setTrainingPage(current => useJobs ? current + 1 : current || 1);
    setView("anima");
  }
  const [sampleRunning, setSampleRunning] = useState(false);
  const [frozen, setFrozen] = useState<ApiSelectionSnapshot>();
  const [keyRuntime, setKeyRuntime] = useState<ApiKeyRuntimeState[]>([]);
  const [editOpen, setEditOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [detailId, setDetailId] = useState<string>();
  const [previewJob, setPreviewJob] = useState<ImageJob>();
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem("theme") as Theme) || "system");
  const [bootError, setBootError] = useState("");
  const [loading, setLoading] = useState(true);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [historicalStats, setHistoricalStats] = useState<HistoricalStats>({ total: 0, succeeded: 0, refused: 0, failed: 0, inputTokens: 0, outputTokens: 0 });
  const [localModels, setLocalModels] = useState<LocalModelState[]>([]);

  // WebView2 TSF 已知 bug（tauri#15436）：含文本的输入框首次聚焦会冻结中文
  // 输入法（Windows 10/11）。挂载时用隐藏空 textarea 预初始化 TSF，规避冻结。
  useEffect(() => {
    if (!isTauri()) return;
    const probe = document.createElement("textarea");
    probe.style.position = "fixed";
    probe.style.opacity = "0";
    probe.style.pointerEvents = "none";
    probe.style.width = "1px";
    probe.style.height = "1px";
    probe.setAttribute("aria-hidden", "true");
    document.body.appendChild(probe);
    probe.focus();
    requestAnimationFrame(() => {
      probe.blur();
      probe.remove();
    });
  }, []);

  const preset = mode === "caption" ? tagPreset : revisionPreset;
  const presetList = mode === "caption" ? tagPresets : revisionPresets;
  const selectedJobs = useMemo(() => jobs.filter((job) => job.selected), [jobs]);
  const targetJobs = selectedJobs.length ? selectedJobs : jobs;
  const filters = useJobFilters(jobs);
  const visibleJobs = filters.visible;
  const running = starting || Boolean(batchId);
  const detailJob = jobs.find((job) => job.id === detailId);

  function addLog(level: LogEntry["level"], scope: LogEntry["scope"], message: string) {
    setLogs((current) => [...current.slice(-999), { id: crypto.randomUUID(), timestamp: nowTime(), level, scope, message }]);
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("theme", theme);
  }, [theme]);

  useEffect(() => {
    if (!isTauri() && import.meta.env.DEV) {
      const demoConnection: ApiConnection = {
        id: "demo-api", name: "视觉模型 API", provider: "openai_compatible", baseUrl: "https://api.example.com/v1",
        headers: {}, keyRefs: [{ id: "demo-key", label: "主 Key", masked: "••••A8F2" }, { id: "demo-key-2", label: "备用 Key", masked: "••••C19D" }],
        totalConcurrency: 4, perKeyConcurrency: 2, timeoutSeconds: 90,
        cachedModels: [{ id: "vision-model-pro", name: "Vision Model Pro" }, { id: "vision-model-fast", name: "Vision Model Fast" }], modelsCachedAt: Date.now()
      };
      const demoTag = { ...createTagPreset(), connectionId: demoConnection.id, modelId: "vision-model-pro" };
      const demoRevision = { ...createRevisionPreset(), connectionId: demoConnection.id, modelId: "vision-model-pro" };
      setConnections([demoConnection]); setTagPresets([demoTag]); setRevisionPresets([demoRevision]); setTagPreset(demoTag); setRevisionPreset(demoRevision);
      setJobs([
        { id: "demo-1", imagePath: "D:\\dataset\\portrait_001.png", captionPath: "D:\\dataset\\portrait_001.txt", fileName: "portrait_001.png", caption: "1girl, solo, long black hair, blue eyes, white dress, soft lighting, upper body", status: "succeeded", selected: false, metrics: { inputTokens: 864, outputTokens: 28, ttftMs: 642, tokensPerSecond: 31.4 } },
        { id: "demo-2", imagePath: "D:\\dataset\\street_002.webp", captionPath: "D:\\dataset\\street_002.txt", fileName: "street_002.webp", caption: "1boy, streetwear, city street, neon lights, night, looking at viewer", status: "running", selected: false },
        { id: "demo-3", imagePath: "D:\\dataset\\scene_003.jpg", captionPath: "D:\\dataset\\scene_003.txt", fileName: "scene_003.jpg", caption: "", status: "pending", selected: false }
      ]);
      setLogs([
        { id: "demo-log-1", timestamp: nowTime(), level: "success", scope: "system", message: "本地数据库和加密凭据库已加载" },
        { id: "demo-log-2", timestamp: nowTime(), level: "info", scope: "caption", message: "portrait_001.png 使用主 Key 完成请求" },
        { id: "demo-log-3", timestamp: nowTime(), level: "info", scope: "caption", message: "street_002.webp 正在接收流式响应" }
      ]);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setBootError("");
    let timeoutId = 0;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = window.setTimeout(() => reject(new Error("初始化超过 15 秒，请点击重试；数据库维护已在后台运行")), 15_000);
    });
    Promise.race([backend.bootstrap(), timeout]).then((data) => {
      if (!active) return;
      setConnections(data.connections);
      const tags = data.tagPresets.length ? data.tagPresets : [createTagPreset()];
      const revisions = data.revisionPresets.length ? data.revisionPresets : [createRevisionPreset()];
      setTagPresets(tags);
      setRevisionPresets(revisions);
      setTagPreset({ ...tags[0], connectionId: tags[0].connectionId || data.connections[0]?.id || "" });
      setRevisionPreset({ ...revisions[0], connectionId: revisions[0].connectionId || data.connections[0]?.id || "" });
      addLog("success", "system", "本地数据库和加密凭据库已加载");
      void backend.queryStats().then(setHistoricalStats).catch(reason => addLog("warn", "system", "读取统计失败：" + String(reason)));
      void backend.listLocalModels().then(setLocalModels).catch(() => undefined);
    }).catch((reason) => {
      if (!active) return;
      setBootError(String(reason));
      addLog("error", "system", `初始化失败：${String(reason)}`);
    }).finally(() => {
      window.clearTimeout(timeoutId);
      if (active) setLoading(false);
    });
    return () => {
      active = false;
      window.clearTimeout(timeoutId);
    };
  }, [bootAttempt]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let dispose: (() => void) | undefined;
    listen<TaskEvent>("task-event", ({ payload }) => {
      const currentBatch = batch.current;
      if (!currentBatch || !shouldHandleMainTaskEvent(payload)) return;
      if (currentBatch.id && payload.batchId !== currentBatch.id) return;
      currentBatch.id = payload.batchId;
      const mode = currentBatch.mode;
      if (payload.type === "log" && payload.message) addLog(payload.level ?? "info", mode, payload.message);
      if (payload.job) {
        setJobs((current) => current.map((job) =>
          job.imagePath === payload.job!.imagePath ? mergeTaskJobUpdate(job, payload.job!) : job
        ));
      }
      if (payload.type === "completed") {
        batch.current = null;
        setStarting(false);
        setBatchId("");
        setFrozen(undefined);
        setKeyRuntime([]);
        if (payload.message) addLog(payload.message.includes("停止") ? "warn" : "success", mode, payload.message);
        void backend.queryStats().then(setHistoricalStats).catch(() => undefined);
      }
    }).then((unlisten) => { if (disposed) unlisten(); else dispose = unlisten; });
    return () => { disposed = true; dispose?.(); };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let dispose: (() => void) | undefined;
    listen<LocalModelEvent>("local-model-event", ({ payload }) => {
      setLocalModels((current) => current.map((model) => model.id === payload.modelId
        ? { ...model, downloading: payload.status === "downloading", received: payload.received, total: payload.total || model.total, error: payload.error, installed: payload.status === "done" }
        : model));
      if (payload.status === "error") addLog("error", "system", `本地模型下载失败：${payload.error ?? "未知错误"}`);
      if (payload.status === "done") addLog("success", "system", `本地模型 ${payload.modelId} 下载完成`);
    }).then((unlisten) => { if (disposed) unlisten(); else dispose = unlisten; });
    return () => { disposed = true; dispose?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let dispose: (() => void) | undefined;
    listen<KeyRuntimeEvent>("key-runtime-event", ({ payload }) => {
      if (payload.batchId === batch.current?.id) setKeyRuntime(payload.keys);
    }).then((unlisten) => { if (disposed) unlisten(); else dispose = unlisten; });
    return () => { disposed = true; dispose?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateRule(index: number, patch: Partial<RefusalRule>) {
    patchPreset({ refusalRules: preset.refusalRules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  }

  function addRule() {
    patchPreset({ refusalRules: [...preset.refusalRules, { id: crypto.randomUUID(), pattern: "", regex: false, caseSensitive: false }] });
  }

  function removeRule(index: number) {
    patchPreset({ refusalRules: preset.refusalRules.filter((_, i) => i !== index) });
  }

  function patchPreset(patch: Partial<TagPreset | RevisionPreset>) {
    if (mode === "caption") setTagPreset((current) => ({ ...current, ...patch }));
    else setRevisionPreset((current) => ({ ...current, ...patch } as RevisionPreset));
  }

  function patchThinking(modeValue: ThinkingMode, budgetValue = preset.thinkingBudget ?? 4096) {
    const connection = connections.find((item) => item.id === preset.connectionId);
    patchPreset({
      thinkingMode: modeValue,
      thinkingBudget: budgetValue,
      requestParams: buildThinkingRequestParams(connection, preset.modelId, modeValue, budgetValue),
    });
  }

  function patchAdvancedModel(patch: Partial<NonNullable<TagPreset["advancedModel"]>>) {
    patchPreset({
      advancedModel: {
        enabled: false,
        connectionId: "",
        modelId: "",
        thinkingMode: "high",
        thinkingBudget: 8192,
        ...(preset.advancedModel ?? {}),
        ...patch,
      },
    });
  }

  function patchAdvancedThinking(modeValue: ThinkingMode, budgetValue = preset.advancedModel?.thinkingBudget ?? 8192) {
    const advanced = preset.advancedModel;
    const connection = connections.find((item) => item.id === advanced?.connectionId);
    patchAdvancedModel({
      thinkingMode: modeValue,
      thinkingBudget: budgetValue,
      requestParams: buildThinkingRequestParams(connection, advanced?.modelId ?? "", modeValue, budgetValue),
    });
  }

  async function loadThumbnailsChunked(items: ImageJob[]) {
    const pending = items.filter((job) => !job.thumbnail).map((job) => job.imagePath);
    for (let index = 0; index < pending.length; index += 40) {
      const chunk = pending.slice(index, index + 40);
      const thumbs = await backend.loadThumbnails(chunk).catch(() => ({} as Record<string, string>));
      setJobs((current) => current.map((job) => thumbs[job.imagePath] ? { ...job, thumbnail: thumbs[job.imagePath] } : job));
    }
  }

  function addImages(added: ImageJob[]) {
    const known = new Set(jobs.map(job => job.imagePath.toLocaleLowerCase()));
    const unique = added.filter(job => {
      const path = job.imagePath.toLocaleLowerCase();
      if (known.has(path)) return false;
      known.add(path);
      return true;
    });
    if (unique.length) {
      setJobs(current => [...current, ...unique]);
      filters.clearFilters();
      if (isTauri()) void loadThumbnailsChunked(unique);
    }
    addLog("info", "system", "已加入 " + unique.length + " 张图片"
      + (added.length > unique.length ? "，忽略 " + (added.length - unique.length) + " 个重复项" : ""));
  }

  async function importImages(kind: "single" | "multiple" | "folder") {
    try {
      const added = kind === "folder" ? await backend.selectFolder(recursive) : await backend.selectImages(kind === "multiple");
      if (added.length) addImages(added);
    } catch (reason) {
      if (!String(reason).toLocaleLowerCase().includes("cancel")) addLog("error", "system", `导入失败：${String(reason)}`);
    }
  }

  async function ignoreJobError(job: ImageJob) {
    try {
      await backend.ignoreReviewError(job.captionPath);
      setJobs((current) => current.map((item) => item.id === job.id ? { ...item, reviewed: true, errorIgnored: true, status: "failed" as const } : item));
      addLog("success", "system", `已忽略 ${job.fileName} 的复核错误，下次复核将跳过`);
    } catch (reason) {
      addLog("error", "system", `忽略失败：${String(reason)}`);
    }
  }

  async function saveCurrentPreset() {
    try {
      await backend.savePreset(mode === "caption" ? "tag" : "revision", preset);
      const connection = connections.find((item) => item.id === preset.connectionId);
      if (connection && preset.modelId && connection.lastModel !== preset.modelId) {
        const savedConnection = await backend.saveConnection({ ...connection, lastModel: preset.modelId });
        setConnections((current) => current.map((item) => item.id === savedConnection.id ? savedConnection : item));
      }
      if (mode === "caption") setTagPresets((list) => [...list.filter((p) => p.id !== tagPreset.id), tagPreset]);
      else setRevisionPresets((list) => [...list.filter((p) => p.id !== revisionPreset.id), revisionPreset]);
      addLog("success", "system", `预设“${preset.name}”已保存`);
    } catch (reason) { addLog("error", "system", `保存预设失败：${String(reason)}`); }
  }

  function duplicatePreset() {
    if (mode === "caption") setTagPreset({ ...tagPreset, id: crypto.randomUUID(), name: `${tagPreset.name} 副本` });
    else setRevisionPreset({ ...revisionPreset, id: crypto.randomUUID(), name: `${revisionPreset.name} 副本` });
  }

  function newPreset() {
    if (mode === "caption") setTagPreset({ ...createTagPreset(), connectionId: preset.connectionId, modelId: preset.modelId, timeoutSeconds: preset.timeoutSeconds, totalConcurrency: preset.totalConcurrency, perKeyConcurrency: preset.perKeyConcurrency });
    else setRevisionPreset({ ...createRevisionPreset(), connectionId: preset.connectionId, modelId: preset.modelId, timeoutSeconds: preset.timeoutSeconds, totalConcurrency: preset.totalConcurrency, perKeyConcurrency: preset.perKeyConcurrency });
  }

  async function deleteCurrentPreset() {
    if (!window.confirm(`确定删除预设“${preset.name}”？历史指标仍会保留。`)) return;
    try {
      await backend.deletePreset(mode === "caption" ? "tag" : "revision", preset.id);
      if (mode === "caption") {
        const remaining = tagPresets.filter((item) => item.id !== preset.id);
        setTagPresets(remaining);
        setTagPreset(remaining[0] ?? createTagPreset());
      } else {
        const remaining = revisionPresets.filter((item) => item.id !== preset.id);
        setRevisionPresets(remaining);
        setRevisionPreset(remaining[0] ?? createRevisionPreset());
      }
      addLog("warn", "system", `预设“${preset.name}”已删除`);
    } catch (reason) {
      addLog("error", "system", `删除预设失败：${String(reason)}`);
    }
  }

  async function start(override?: ImageJob[], retryOverride?: { connectionId?: string; modelId?: string; localModelId?: string }) {
    if (batch.current) return;
    const candidates =
        override ?? (mode === "caption" ? targetJobs : revisionCandidates(targetJobs, reviewAgain));
    if (candidates.length === 0) {
        addLog("info", mode, "没有待复核的图片（已复核的默认跳过，可勾选“重新复核已复核”）");
        return;
    }
    const isLocal = retryOverride ? !!retryOverride.localModelId : mode === "caption" && preset.source === "local";
    if (isLocal) {
      if (!(retryOverride?.localModelId ?? preset.localModelId)) return addLog("error", mode, "请先选择本地打标模型");
    } else {
      if (retryOverride) {
        const retryConnectionId = retryOverride.connectionId ?? preset.connectionId;
        const retryModelId = retryOverride.modelId ?? preset.modelId;
        if (!retryConnectionId.trim() || !retryModelId.trim()) return addLog("error", mode, "请为单图重试选择 API 连接和模型");
      } else {
        const active = effectiveChannels(preset).filter((c) => c.connectionId.trim());
        if (active.length === 0) return addLog("error", mode, "请至少启用一个渠道并选择模型");
        if (active.some((c) => !c.modelId.trim())) return addLog("error", mode, "请为每个启用的渠道选择模型");
      }
    }
    if (preset.advancedModel?.enabled && (!preset.advancedModel.connectionId.trim() || !preset.advancedModel.modelId.trim())) {
      return addLog("error", mode, "高级模型已启用，请选择 API 提供商连接和模型");
    }
    const session = { id: "", mode };
    batch.current = session;
    setStarting(true);
    try {
      let snapshot = {
        ...buildSnapshot(preset, connections),
        ...(retryOverride ?? {}),
      };
      if (isLocal) {
        snapshot.connectionId = "";
        snapshot.connectionName = "本地模型";
        snapshot.modelId = retryOverride?.localModelId ?? preset.localModelId ?? "";
        snapshot.localModelId = retryOverride?.localModelId ?? preset.localModelId;
      } else if (retryOverride) {
        snapshot = applyApiRetryTarget(snapshot, connections, retryOverride);
      } else {
        snapshot.localModelId = undefined;
      }
      const candidateIds = new Set(candidates.map(job => job.id));
      setJobs((current) => current.map((job) => candidateIds.has(job.id) ? { ...job, status: "pending", error: undefined, refusal: undefined, keyLabel: undefined } : job));
      const id = await backend.startBatch({
        kind: mode,
        imagePaths: candidates.map((job) => job.imagePath),
        presetId: preset.id,
        selectionSnapshot: snapshot,
        overwrite: mode === "revision" || overwrite
      });
      // A fully skipped batch may emit completed before the invoke resolves.
      if (batch.current !== session) return;
      session.id = id;
      setBatchId(id);
      setStarting(false);
      setFrozen(snapshot);
      setKeyRuntime([]);
      void backend.getTaskRuntime(id).then((state) => state && batch.current === session && setKeyRuntime(state.keys)).catch(() => undefined);
      addLog("info", mode, `批次已开始，共 ${candidates.length} 张图片`);
    } catch (reason) {
      if (batch.current !== session) return;
      batch.current = null;
      setStarting(false);
      const original = new Map(candidates.map(job => [job.id, job]));
      setJobs(current => current.map(job => {
        const before = original.get(job.id);
        return before ? { ...job, status: before.status, error: before.error, refusal: before.refusal, keyLabel: before.keyLabel } : job;
      }));
      addLog("error", mode, "启动失败：" + String(reason));
    }
  }

  function retryJobFromDrawer(job: ImageJob, target: { connectionId?: string; modelId?: string; localModelId?: string }) {
    void start([job], target);
  }

  async function stop() {
    if (!batchId) return;
    try { await backend.cancelBatch(batchId); addLog("warn", mode, "已请求停止当前批次"); }
    catch (reason) { addLog("error", mode, `停止失败：${String(reason)}`); }
  }

  async function saveConnection(connection: ApiConnection) {
    const saved = await backend.saveConnection(connection);
    setConnections((current) => [...current.filter((item) => item.id !== saved.id), saved]);
    if (!preset.connectionId) patchPreset({ connectionId: saved.id });
    addLog("success", "system", `API 连接“${saved.name}”已保存`);
  }

  async function deleteConnection(id: string) {
    try {
      await backend.deleteConnection(id);
      setConnections((current) => current.filter((item) => item.id !== id));
      if (preset.connectionId === id) patchPreset({ connectionId: "", modelId: "" });
    } catch (reason) {
      addLog("error", "system", `删除连接失败：${String(reason)}`);
    }
  }

  const applyEditResults = useCallback((batch: CaptionEditBatch) => {
    const applied = new Set((batch.results ?? []).filter(item => item.status === "applied").map(item => item.path));
    const byPath = new Map(batch.previews.filter(p => applied.has(p.path)).map(p => [p.path, p.after]));
    if (byPath.size === 0 && !batch.previews.some((item) => item.changed)) {
      addLog("warn", "edit", "批量编辑：没有文件被修改");
      return;
    }
    setJobs((current) => current.map((job) => byPath.has(job.captionPath)
      ? { ...job, caption: byPath.get(job.captionPath) ?? job.caption, updatedAt: new Date().toISOString() }
      : job));
    const conflicts = batch.results?.filter((item) => item.status === "conflict").length ?? 0;
    addLog("success", "edit", `批量编辑完成，应用 ${byPath.size} 个文件${conflicts ? `，${conflicts} 个冲突已跳过` : ""}`);
  }, []);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <img className="studio-icon" src={studioIcon} alt="LoRA Caption Studio" />
        <nav aria-label="工作区">
          {([
            ["sample", "抽选", Shuffle], ["tasks", "打标任务", Layers3],
            ["anima", "Anima 训练", Cpu], ["postprocess", "模型后处理", ShieldCheck],
            ["history", "版本历史", History], ["stats", "使用统计", BarChart3], ["connections", "API 连接", Settings2],
          ] as const).map(([key, label, Icon]) =>
            <button key={key} aria-current={view === key ? "page" : undefined} aria-label={label} title={label}
              disabled={key === "sample" ? running : sampleRunning}
              onClick={() => key === "anima" ? openTraining() : setView(key)}>
              <Icon size={20} />{label}
              {((key === "anima" && training) || (key === "tasks" && running) || (key === "sample" && sampleRunning)) && <i aria-label="运行中" />}
            </button>)}
        </nav>
        <div className="theme-switcher">
          {([["light", "浅色主题", Sun], ["system", "跟随系统", Monitor], ["dark", "深色主题", Moon]] as const).map(([key, label, Icon]) =>
            <button key={key} aria-label={label} title={label} aria-pressed={theme === key} onClick={() => setTheme(key)}><Icon size={15} /></button>)}
        </div>
      </aside>

      <main className="main-shell" ref={mainRef}>
        <header className="topbar">
          <h1>{{ tasks: "图像打标", sample: "图片抽选", connections: "API 连接", history: "版本历史", postprocess: "模型后处理", anima: "Anima LoRA 训练", stats: "使用统计" }[view]}</h1>
          {view === "tasks" && <div className="toolbar-actions">
            <label className="check compact"><input type="checkbox" checked={recursive} onChange={e => setRecursive(e.target.checked)} />包含子文件夹</label>
            <button className="button ghost" onClick={() => void importImages("single")}><FilePlus2 size={16} />选择单张</button>
            <button className="button ghost" onClick={() => void importImages("multiple")}><ImagePlus size={16} />批量选择</button>
            <button className="button primary" onClick={() => void importImages("folder")}><FolderOpen size={16} />选择文件夹</button>
          </div>}
        </header>

        <Suspense fallback={<div className="center-state">加载中…</div>}>
        {loading ? <div className="center-state"><Sparkles className="pulse" /><h2>正在准备工作区</h2></div> : bootError ? <div className="center-state error-state"><CircleAlert /><h2>初始化失败</h2><p>{bootError}</p><button className="button primary" onClick={() => setBootAttempt((value) => value + 1)}><RefreshCcw size={16} />重试初始化</button></div> : view === "sample" ? <SampleView connections={connections} onManageConnections={() => setView("connections")} onAiRunningChange={setSampleRunning} onStart={items => { addImages(items); setView("tasks"); }} onLog={(level, scope, message) => addLog(level, scope, message)} /> : view === "tasks" ? <div className="task-page">
          <section className="control-card">
            <div className="settings-scroll">
            <div className="mode-row">
              <div className="segmented large"><button className={mode === "caption" ? "active" : ""} onClick={() => setMode("caption")}><WandSparkles size={16} />生成标签</button><button className={mode === "revision" ? "active" : ""} onClick={() => setMode("revision")}><RefreshCcw size={16} />模型复核</button></div>
              <div className="preset-control"><span>预设</span><select aria-label="打标预设" value={preset.id} onChange={(e) => { const found = presetList.find((p) => p.id === e.target.value); if (found) mode === "caption" ? setTagPreset(found as TagPreset) : setRevisionPreset(found as RevisionPreset); }}>{presetList.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select><input className="preset-name" aria-label="预设名称" value={preset.name} onChange={(e) => patchPreset({ name: e.target.value })} /><button className="icon-button mini" onClick={newPreset} title="新建预设" aria-label="新建预设"><Plus size={15} /></button><button className="icon-button mini" onClick={duplicatePreset} title="复制为新预设" aria-label="复制预设"><Copy size={15} /></button><button className="icon-button mini" onClick={() => void saveCurrentPreset()} title="保存预设" aria-label="保存预设"><Save size={15} /></button><button className="icon-button mini danger" onClick={() => void deleteCurrentPreset()} title="删除预设" aria-label="删除预设"><Trash2 size={15} /></button></div>
            </div>
            <div className="api-row">
              <div className="source-cell">
                {mode === "caption" && (
                  <div className="segmented source-switch">
                    <button className={preset.source !== "local" ? "active" : ""} onClick={() => patchPreset({ source: "api" })} title="使用云端 LLM 视觉 API 打标">LLM API</button>
                    <button className={preset.source === "local" ? "active" : ""} onClick={() => patchPreset({ source: "local" })} title="使用本地 WD tagger 模型离线打标">WD tagger</button>
                  </div>
                )}
                {preset.source === "local" && mode === "caption" ? (
                  <LocalModelPicker models={localModels} selectedId={preset.localModelId ?? ""} disabled={running} onSelect={(id) => patchPreset({ localModelId: id, modelId: id })} onDownload={(id) => void backend.downloadLocalModel(id).catch((reason) => addLog("error", "system", `下载失败：${String(reason)}`))} onRefresh={() => void backend.listLocalModels().then(setLocalModels).catch(() => undefined)} />
                ) : (
                  <ChannelsEditor
                    connections={connections}
                    channels={effectiveChannels(preset)}
                    disabled={running}
                    onModelsRefreshed={(connectionId, models) => {
                      const connection = connections.find((c) => c.id === connectionId);
                      if (!connection) return;
                      const saved = { ...connection, cachedModels: models, modelsCachedAt: Date.now() };
                      void backend.saveConnection(saved).then((updated) => setConnections((cur) => cur.map((c) => c.id === updated.id ? updated : c))).catch(() => setConnections((cur) => cur.map((c) => c.id === saved.id ? saved : c)));
                    }}
                    onChange={(channels) => {
                      const first = channels.find((c) => c.connectionId.trim());
                      const nextConnection = connections.find((item) => item.id === first?.connectionId);
                      const nextModel = first?.modelId ?? "";
                      const thinkingMode = preset.thinkingMode ?? "default";
                      patchPreset({
                        channels,
                        connectionId: first?.connectionId ?? "",
                        modelId: nextModel,
                        requestParams: buildThinkingRequestParams(nextConnection, nextModel, thinkingMode, preset.thinkingBudget ?? 4096),
                      });
                    }}
                    onManage={() => setView("connections")}
                  />
                )}
              </div>
              <label className="prompt-field"><span>{mode === "caption" ? "系统提示词" : "复核提示词"}</span><textarea value={preset.systemPrompt} onChange={(e) => patchPreset({ systemPrompt: e.target.value })} /></label>

            </div>
            <button className={`button small advanced-toggle ${advancedOpen ? "active" : ""}`} onClick={() => setAdvancedOpen((open) => !open)} aria-expanded={advancedOpen}><SlidersHorizontal size={14} />高级设置</button>
            {advancedOpen && <div className="advanced-settings">
              <div className="adv-row params">
                <label>Temperature<input type="number" min={0} max={2} step={0.1} value={preset.temperature} onChange={(e) => patchPreset({ temperature: Number(e.target.value) })} /></label>
                <label>最大输出 Token<input type="number" min={16} max={32768} value={preset.maxTokens} onChange={(e) => patchPreset({ maxTokens: Number(e.target.value) })} /></label>
                <label>请求超时（秒）<input type="number" min={10} max={600} value={preset.timeoutSeconds} onChange={(e) => patchPreset({ timeoutSeconds: Number(e.target.value) })} /></label>
                <label>每 Key 并发<input type="number" min={1} max={8} value={preset.perKeyConcurrency} onChange={(e) => patchPreset({ perKeyConcurrency: Number(e.target.value) })} /></label>
              </div>
              {preset.source !== "local" && <div className="adv-row thinking-params">
                <span className="adv-label">模型思考</span>
                <label>思考额度<select aria-label={`${mode === "caption" ? "打标" : "复核"}思考额度`} value={preset.thinkingMode ?? "default"} onChange={(e) => patchThinking(e.target.value as ThinkingMode)}><option value="default">跟随连接默认</option><option value="off">关闭/最小</option><option value="minimal">极低</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option><option value="xhigh">极高</option><option value="custom">自定义 Token</option></select></label>
                {(preset.thinkingMode ?? "default") === "custom" && <label>思考 Token<input aria-label={`${mode === "caption" ? "打标" : "复核"}自定义思考 Token`} type="number" min={0} max={131072} value={preset.thinkingBudget ?? 4096} onChange={(e) => { const budget = Math.min(131072, Math.max(0, Math.floor(Number(e.target.value)))); patchThinking("custom", budget); }} /></label>}
                <small>自动适配：{detectThinkingFamily(connections.find((item) => item.id === preset.connectionId), preset.modelId)}</small>
              </div>}
              <div className="adv-row advanced-model-settings">
                <span className="adv-label">高级模型</span>
                <label className="check compact advanced-model-enable"><input type="checkbox" checked={preset.advancedModel?.enabled ?? false} onChange={(e) => {
                  const connectionId = preset.advancedModel?.connectionId || preset.connectionId || connections[0]?.id || "";
                  const connection = connections.find((item) => item.id === connectionId);
                  const modelId = preset.advancedModel?.modelId || connection?.lastModel || connection?.cachedModels?.[0]?.id || "";
                  const thinkingMode = preset.advancedModel?.thinkingMode ?? "high";
                  const thinkingBudget = preset.advancedModel?.thinkingBudget ?? 8192;
                  patchAdvancedModel({ enabled: e.target.checked, connectionId, modelId, requestParams: buildThinkingRequestParams(connection, modelId, thinkingMode, thinkingBudget) });
                }} />长度骤减时自动审核</label>
                {(preset.advancedModel?.enabled ?? false) && <div className="advanced-model-body">
                  <ApiModelSelector
                    connections={connections}
                    connectionId={preset.advancedModel?.connectionId ?? ""}
                    modelId={preset.advancedModel?.modelId ?? ""}
                    disabled={running}
                    onConnectionChange={(connectionId) => {
                      const connection = connections.find((item) => item.id === connectionId);
                      const modelId = connection?.lastModel ?? connection?.cachedModels?.[0]?.id ?? "";
                      const thinkingMode = preset.advancedModel?.thinkingMode ?? "high";
                      const thinkingBudget = preset.advancedModel?.thinkingBudget ?? 8192;
                      patchAdvancedModel({ connectionId, modelId, requestParams: buildThinkingRequestParams(connection, modelId, thinkingMode, thinkingBudget) });
                    }}
                    onModelChange={(modelId) => {
                      const connection = connections.find((item) => item.id === preset.advancedModel?.connectionId);
                      const thinkingMode = preset.advancedModel?.thinkingMode ?? "high";
                      const thinkingBudget = preset.advancedModel?.thinkingBudget ?? 8192;
                      patchAdvancedModel({ modelId, requestParams: buildThinkingRequestParams(connection, modelId, thinkingMode, thinkingBudget) });
                    }}
                    onManage={() => setView("connections")}
                  />
                  <span className="advanced-provider">提供商：{connections.find((item) => item.id === preset.advancedModel?.connectionId)?.provider ?? "未选择"}</span>
                  <label>思考额度<select aria-label={`${mode === "caption" ? "打标" : "复核"}高级模型思考额度`} value={preset.advancedModel?.thinkingMode ?? "high"} onChange={(e) => patchAdvancedThinking(e.target.value as ThinkingMode)}><option value="default">跟随连接默认</option><option value="off">关闭/最小</option><option value="minimal">极低</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option><option value="xhigh">极高</option><option value="custom">自定义 Token</option></select></label>
                  {(preset.advancedModel?.thinkingMode ?? "high") === "custom" && <label>思考 Token<input aria-label={`${mode === "caption" ? "打标" : "复核"}高级模型自定义思考 Token`} type="number" min={0} max={131072} value={preset.advancedModel?.thinkingBudget ?? 8192} onChange={(e) => patchAdvancedThinking("custom", Math.min(131072, Math.max(0, Math.floor(Number(e.target.value)))))} /></label>}
                </div>}
              </div>
              {preset.source === "local" && (
                <div className="adv-row local-params">
                  <span className="adv-label">本地模型参数</span>
                  <label title="置信度阈值（0-1），低于此分数的标签被丢弃">阈值<input type="number" min={0} max={1} step={0.05} value={preset.localThreshold ?? 0.35} onChange={(e) => patchPreset({ localThreshold: Math.min(1, Math.max(0, Number(e.target.value))) })} /></label>
                  <label title="0 表示不限">最多标签<input type="number" min={0} max={500} value={preset.localMaxTags ?? 0} onChange={(e) => patchPreset({ localMaxTags: Math.max(0, Math.floor(Number(e.target.value))) })} /></label>
                  <label className="check compact"><input type="checkbox" checked={preset.localKeepUnderscores ?? false} onChange={(e) => patchPreset({ localKeepUnderscores: e.target.checked })} />保留下划线</label>
                </div>
              )}
              <div className="adv-row rules">
                <span className="adv-label">拒绝规则</span>
                {rulesOpen ? (
                  <div className="rules-panel">
                    <div className="builtin-rules">
                      <small>内置规则</small>
                      {BUILTIN_RULE_INFO.map((rule) => (
                        <span className="rule-chip" key={rule.source} title={rule.source}>{rule.label}</span>
                      ))}
                    </div>
                    <div className="rules-list">
                      {preset.refusalRules.map((rule, index) => (
                        <div className="rule-row" key={rule.id}>
                          <input value={rule.pattern} onChange={(e) => updateRule(index, { pattern: e.target.value })} placeholder="拒绝关键词或正则表达式" />
                          <label className="check compact"><input type="checkbox" checked={rule.regex} onChange={(e) => updateRule(index, { regex: e.target.checked })} />正则</label>
                          <label className="check compact"><input type="checkbox" checked={rule.caseSensitive} onChange={(e) => updateRule(index, { caseSensitive: e.target.checked })} />大小写</label>
                          <button className="icon-button mini danger" onClick={() => removeRule(index)} aria-label="删除拒绝规则"><Trash2 size={14} /></button>
                        </div>
                      ))}
                      {preset.refusalRules.length === 0 && <span className="muted">暂无自定义规则</span>}
                    </div>
                    <button className="text-button" onClick={addRule}><Plus size={14} />添加自定义规则</button>
                  </div>
                ) : (
                  <span className="rules-summary">{preset.refusalRules.length} 条自定义规则</span>
                )}
                <button className="button small" onClick={() => setRulesOpen((open) => !open)}>{rulesOpen ? "收起" : "编辑自定义规则"}</button>
              </div>
            </div>}

          {running && frozen && (
            <section className="frozen-banner">
              <div className="frozen-title"><Clock3 size={15} /><b>当前批次</b></div>
              <div className="frozen-chips">
                <span>连接：{frozen.connectionName || frozen.connectionId}{(frozen.connectionIds?.length ?? 0) > 1 ? `（${frozen.connectionIds!.length} 个渠道叠加）` : ""}</span>
                <span>模型：{frozen.modelId}</span>
                {frozen.advancedModel?.enabled && <span>高级审核：{frozen.advancedModel.modelId}</span>}
                <span>超时：{frozen.timeoutSeconds}s</span>
                <span>每 Key 并发：{frozen.perKeyConcurrency}</span>
                <span>覆盖：{overwrite || mode === "revision" ? "允许" : "保留"}</span>
              </div>
            </section>
          )}

          {running && keyRuntime.length > 0 && (
            <section className="key-runtime">
              <div className="key-runtime-title"><KeyRound size={14} />Key 实时状态</div>
              <div className="key-runtime-list">
                {keyRuntime.map((key) => (
                  <article key={key.key.id} className={key.disabled ? "disabled" : ""}>
                    <b>{key.key.label}</b>
                    <span>{key.key.masked}</span>
                    <em>{key.active > 0 ? `${key.active} 活动` : "空闲"}</em>
                    <small>成功 {key.succeeded} · 失败 {key.failed}</small>
                    <small>Token {key.tokens.toLocaleString()}</small>
                    {key.cooldownRemainingMs != null && key.cooldownRemainingMs > 0 && <small className="cooldown">冷却 {(key.cooldownRemainingMs / 1000).toFixed(0)}s</small>}
                    {key.disabled && <small className="disabled-reason">{key.disableReason ?? "已停用"}</small>}
                  </article>
                ))}
              </div>
            </section>
          )}

            </div>
              <div className="run-controls">{mode === "revision" ? <label className="check compact"><input type="checkbox" checked={reviewAgain} onChange={(e) => setReviewAgain(e.target.checked)} />重新复核已复核</label> : <label className="check compact"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />覆盖已有标签</label>}{running ? <button className="button stop" disabled={starting} onClick={() => void stop()}><Square size={15} fill="currentColor" />停止</button> : <button className="button primary run" disabled={!jobs.length} onClick={() => void start()}><Play size={16} fill="currentColor" />{mode === "caption" ? "开始打标" : "开始复核"}</button>}</div>
          </section>
          <TaskWorkspace jobs={jobs} selected={selectedJobs} filters={filters} running={running} training={training}
            logs={logs} onClearLogs={() => setLogs([])} onImport={() => void importImages("folder")}
            onClear={() => setJobs([])} onEdit={() => setEditOpen(true)} onTrain={() => openTraining(true)}
            onRetry={items => void start(items)} onOpen={setDetailId} onPreview={setPreviewJob} onIgnoreError={ignoreJobError}
            onSelect={(items, selected) => {
              const ids = new Set(items.map(j => j.id));
              setJobs(current => current.map(job => ids.has(job.id) ? { ...job, selected } : job));
            }} />
        </div> : view === "connections" ? <ConnectionsView connections={connections} onSave={saveConnection} onDelete={deleteConnection} onLog={addLog} /> : view === "history" ? <HistoryView onRestored={captions =>
          setJobs(current => current.map(job => Object.prototype.hasOwnProperty.call(captions, job.captionPath)
            ? { ...job, caption: captions[job.captionPath] } : job))}
          onLog={addLog} /> : view === "postprocess" ? <PostprocessView checkpoint={checkpoint} /> : view === "anima" ? null : <StatsView connections={connections} presets={tagPresets} />}
        {trainingPage > 0 && <div hidden={view !== "anima"}>
          <AnimaTrainingDesigner key={trainingPage} jobs={jobs} captioning={running} onRunningChange={setTraining}
            onPreview={setPreviewJob} onPostprocess={path => { setCheckpoint(path); setView("postprocess"); }} />
        </div>}
        </Suspense>
      </main>

      <BatchEditDialog
        open={editOpen}
        selectedPaths={selectedJobs.map((job) => job.captionPath)}
        filteredPaths={visibleJobs.map((job) => job.captionPath)}
        allPaths={jobs.map((job) => job.captionPath)}
        counts={{ selected: selectedJobs.length, filtered: visibleJobs.length, all: jobs.length }}
        onOpenChange={setEditOpen}
        onApplied={applyEditResults}
      />
      <DetailDrawer job={detailJob} connections={connections} defaultConnectionId={preset.connectionId} defaultModelId={preset.modelId} localMode={preset.source === "local"} localModelId={preset.localModelId} onClose={() => setDetailId(undefined)} onSaved={(caption) => setJobs((current) => current.map((job) => job.id === detailId ? { ...job, caption } : job))} onRetry={retryJobFromDrawer} />
      <ImageLightbox path={previewJob?.imagePath} name={previewJob?.fileName} thumbnail={previewJob?.thumbnail} onClose={() => setPreviewJob(undefined)} />
    </div>
  );
}

function MetricCard({ icon, label, value, sub, tone }: { icon: React.ReactNode; label: string; value: string; sub: string; tone: string }) {
  return <article className={`metric-card ${tone}`}><div className="metric-icon">{icon}</div><div><span>{label}</span><b>{value}</b><small>{sub}</small></div></article>;
}

const SOURCE_LABELS: Record<string, string> = {
  manual: "手动编辑",
  batch_edit: "批量编辑",
  revision: "模型修订",
  undo: "撤销恢复",
};

export function HistoryView({ onRestored, onLog }: { onRestored: (captions: Record<string, string>) => void; onLog: (level: LogEntry["level"], scope: LogEntry["scope"], message: string) => void }) {
  const [versions, setVersions] = useState<CaptionVersion[]>([]);
  const [editBatches, setEditBatches] = useState<EditBatchRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [undoResult, setUndoResult] = useState<UndoBatchResult>();
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  const reload = useCallback(() => {
    void backend.listVersions().then(setVersions).catch(() => setVersions([]));
    void backend.listEditBatches().then(setEditBatches).catch(() => setEditBatches([]));
  }, []);

  useEffect(() => { if (isTauri()) reload(); }, [reload]);

  async function restore(version: CaptionVersion) {
    if (!window.confirm(`恢复 ${version.captionPath} 到该版本的内容？当前内容将被覆盖并记录为新的历史版本。`)) return;
    setBusy(true);
    try {
      await backend.restoreVersion(version.id);
      onRestored({ [version.captionPath]: version.oldContent });
      onLog("success", "edit", `已恢复版本：${version.captionPath}`);
      reload();
    } catch (reason) {
      onLog("error", "edit", `恢复失败：${String(reason)}`);
    } finally {
      setBusy(false);
    }
  }

  async function restoreMany(picked: CaptionVersion[]) {
    const targets = dedupeRestoreTargets(picked);
    if (!window.confirm(`恢复所选 ${targets.length} 个文件的版本？当前内容将被覆盖并记录为新的历史版本。`)) return;
    setBusy(true);
    let ok = 0;
    let failed = 0;
    const restored: Record<string, string> = {};
    try {
      for (const version of targets) {
        try {
          await backend.restoreVersion(version.id);
          restored[version.captionPath] = version.oldContent;
          ok += 1;
        } catch (reason) {
          failed += 1;
          onLog("error", "edit", `恢复失败：${version.captionPath}：${String(reason)}`);
        }
      }
      onRestored(restored);
      if (ok > 0) onLog("success", "edit", `已批量恢复 ${ok} 个版本${failed ? `，失败 ${failed} 个` : ""}`);
      setSelectedIds(new Set());
      reload();
    } finally {
      setBusy(false);
    }
  }

  async function undoBatch(batchId: string) {
    if (!window.confirm(`撤销批次 ${batchId.slice(0, 8)}… 的全部修改？仅恢复仍等于该批次新内容的文件，外部修改过的文件将保留并列出。`)) return;
    setBusy(true);
    try {
      const result = await backend.undoBatch(batchId);
      setUndoResult(result);
      if (result.restoredCaptions) onRestored(result.restoredCaptions);
      onLog("success", "edit", `批次撤销完成：恢复 ${result.restored.length} 个，冲突 ${result.conflicts.length} 个`);
      reload();
    } catch (reason) {
      onLog("error", "edit", `撤销失败：${String(reason)}`);
    } finally {
      setBusy(false);
    }
  }

  if (!isTauri()) {
    return <section className="page-card"><div className="page-card-header"><History /><div><h2>最近修改</h2><p>暂无历史记录</p></div></div></section>;
  }

  const batchIds = Array.from(new Set(versions.map((v) => v.batchId).filter(Boolean) as string[]))
    .filter((id) => !editBatches.some((batch) => batch.id === id));

  return (
    <div className="stats-page">
      <section className="page-card">
        <div className="page-card-header"><History /><div><h2>全局版本历史</h2></div><button className="button ghost small" onClick={reload}><RefreshCcw size={14} />刷新</button></div>
        {editBatches.length > 0 && <div className="batch-list">{editBatches.map((batch) => (
          <article key={batch.id} className="batch-record">
            <div><b>批量编辑批次</b><small>{new Date(batch.createdAt).toLocaleString()} · 影响 {batch.affected} · 跳过 {batch.skipped} · 错误 {batch.errors} · {batch.applied ? "已应用" : "未应用"}</small></div>
            <span className="rule-chip">{batch.rule.mode} / {batch.rule.action}{batch.rule.content ? ` / ${batch.rule.content.slice(0, 24)}` : ""}</span>
            {batch.applied && <button className="button ghost small danger" disabled={busy} onClick={() => void undoBatch(batch.id)}><RotateCcw size={14} />撤销整批</button>}
          </article>
        ))}</div>}
        {undoResult && <div className="undo-summary"><b>撤销结果</b><span>恢复 {undoResult.restored.length} 个</span>{undoResult.skipped.length > 0 && <span>跳过 {undoResult.skipped.length}</span>}{undoResult.conflicts.length > 0 && <span className="conflict">冲突保留 {undoResult.conflicts.length} 个（已被外部修改）</span>}{undoResult.errors.length > 0 && <span className="conflict">错误 {undoResult.errors.length}</span>}</div>}
        <div className="history-toolbar">
          <label className="check compact"><input type="checkbox" checked={versions.length > 0 && selectedIds.size === versions.length} onChange={(e) => setSelectedIds(e.target.checked ? new Set(versions.map((v) => v.id)) : new Set())} />选择全部</label>
          <button className="button small" disabled={busy || selectedIds.size === 0} onClick={() => void restoreMany(versions.filter((v) => selectedIds.has(v.id)))}><RotateCcw size={14} />恢复所选 ({selectedIds.size})</button>
        </div>
        <div className="history-list">
          {versions.length === 0 ? <div className="empty-state compact"><History size={28} /><h2>暂无修改历史</h2></div> : versions.map((version) => (
            <article key={version.id} className={`history-entry ${selectedIds.has(version.id) ? "selected" : ""}`}>
              <label className="row-check"><input type="checkbox" checked={selectedIds.has(version.id)} onChange={(e) => setSelectedIds((current) => { const next = new Set(current); if (e.target.checked) next.add(version.id); else next.delete(version.id); return next; })} aria-label={`选择版本 ${version.id}`} /></label>
              <div className="history-main">
                <b>{version.captionPath}</b>
                <small>{new Date(version.createdAt).toLocaleString()} · {SOURCE_LABELS[version.source] ?? version.source}{version.batchId ? ` · 批次 ${version.batchId.slice(0, 8)}…` : ""}</small>
                <p><em>{version.oldContent || "（空）"}</em> <ChevronRight size={13} /> <em className="after">{version.newContent || "（空）"}</em></p>
              </div>
              <button className="button ghost small" disabled={busy} onClick={() => void restore(version)}><RotateCcw size={14} />恢复此版本</button>
            </article>
          ))}
        </div>
        {versions.length >= 500 && <p className="muted note">仅显示最近 500 条记录</p>}
      </section>
      {batchIds.length > 0 && (
        <section className="page-card">
          <div className="page-card-header"><Layers3 /><div><h2>按批次撤销</h2></div></div>
          <div className="batch-list">{batchIds.map((id) => (
            <article key={id} className="batch-record">
              <div><b>批次 {id.slice(0, 8)}…</b><small>{versions.filter((v) => v.batchId === id).length} 条版本记录</small></div>
              <button className="button ghost small danger" disabled={busy} onClick={() => void undoBatch(id)}><RotateCcw size={14} />撤销整批</button>
            </article>
          ))}</div>
        </section>
      )}
    </div>
  );
}

const GROUP_LABELS: Record<StatsGroupBy, string> = {
  kind: "任务类型",
  batch: "批次",
  connection: "API 连接",
  model: "模型",
  preset: "预设",
  key: "API Key",
};

export function StatsView({ connections, presets }: { connections: ApiConnection[]; presets: TagPreset[] }) {
  const [groupBy, setGroupBy] = useState<StatsGroupBy>("kind");
  const [breakdown, setBreakdown] = useState<StatsBreakdown>();
  const [error, setError] = useState("");
  const [connectionFilter, setConnectionFilter] = useState("");

  useEffect(() => {
    if (!isTauri()) return;
    backend.queryStatsBreakdown({ groupBy, connectionId: connectionFilter || undefined })
      .then(setBreakdown)
      .catch((reason) => setError(String(reason)));
  }, [groupBy, connectionFilter]);

  return (
    <div className="stats-page">
      <section className="page-card stats-summary">
        <div className="page-card-header"><BarChart3 /><div><h2>历史汇总</h2></div></div>
        <section className="metric-grid">
          <MetricCard icon={<CheckCircle2 />} label="历史成功" value={String(breakdown?.summary.succeeded ?? "—")} sub={`共 ${breakdown?.summary.total ?? "—"} 个请求`} tone="green" />
          <MetricCard icon={<CircleAlert />} label="拒绝与失败" value={String((breakdown?.summary.refused ?? 0) + (breakdown?.summary.failed ?? 0))} sub={`${breakdown?.summary.refused ?? 0} 拒绝 · ${breakdown?.summary.failed ?? 0} 失败`} tone="orange" />
          <MetricCard icon={<Zap />} label="历史 Token" value={((breakdown?.summary.inputTokens ?? 0) + (breakdown?.summary.outputTokens ?? 0)).toLocaleString()} sub={`${breakdown?.summary.inputTokens ?? 0} 输入 · ${breakdown?.summary.outputTokens ?? 0} 输出`} tone="purple" />
          <MetricCard icon={<Clock3 />} label="历史平均 TTFT" value={breakdown?.summary.averageTtftMs == null ? "—" : `${breakdown.summary.averageTtftMs.toFixed(0)} ms`} sub={breakdown?.summary.averageTokensPerSecond == null ? "Token 速度未提供" : `${breakdown.summary.averageTokensPerSecond.toFixed(1)} t/s`} tone="blue" />
        </section>
      </section>
      <section className="page-card">
        <div className="page-card-header"><Activity /><div><h2>分组统计</h2></div><div className="stats-filters">
          <select aria-label="分组维度" value={groupBy} onChange={(e) => setGroupBy(e.target.value as StatsGroupBy)}>{Object.entries(GROUP_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
          <select aria-label="连接筛选" value={connectionFilter} onChange={(e) => setConnectionFilter(e.target.value)}><option value="">全部连接</option>{connections.map((connection) => <option key={connection.id} value={connection.id}>{connection.name}</option>)}</select>
        </div></div>
        {error && <div className="inline-error">{error}</div>}
        {!breakdown ? <div className="empty-state compact"><BarChart3 size={28} /><h2>暂无指标数据</h2></div> : breakdown.rows.length === 0 ? <div className="empty-state compact"><BarChart3 size={28} /><h2>该分组下没有记录</h2></div> : (
          <div className="breakdown-table">
            <div className="breakdown-row header"><span>分组</span><span>请求</span><span>成功</span><span>拒绝</span><span>失败</span><span>输入 Token</span><span>输出 Token</span><span>平均 TTFT</span><span>平均速度</span></div>
            {breakdown.rows.map((row) => (
              <div className="breakdown-row" key={`${row.group}-${row.label}`}>
                <span><b>{row.label || row.group}</b>{row.label !== row.group && <small>{row.group}</small>}</span>
                <span>{row.total}</span><span className="ok">{row.succeeded}</span><span className="warn">{row.refused}</span><span className="bad">{row.failed}</span>
                <span>{row.inputTokens.toLocaleString()}</span><span>{row.outputTokens.toLocaleString()}</span>
                <span>{row.averageTtftMs == null ? "未提供" : `${row.averageTtftMs.toFixed(0)} ms`}</span>
                <span>{row.averageTokensPerSecond == null ? "未提供" : `${row.averageTokensPerSecond.toFixed(1)} t/s`}</span>
              </div>
            ))}
          </div>
        )}
      </section>
      <section className="page-card">
        <div className="page-card-header"><Settings2 /><div><h2>API 连接概览</h2></div></div>
        <div className="connection-stats">{connections.map((connection) => <article key={connection.id}><span className={`provider-dot ${connection.provider}`} /><div><b>{connection.name}</b><small>{connection.baseUrl}</small></div><em>{connection.keyRefs.length} Keys</em><span>{connection.timeoutSeconds}s 超时</span></article>)}</div>
      </section>
    </div>
  );
}

export default App;
