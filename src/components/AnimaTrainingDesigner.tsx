import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Check,
  Copy,
  Cpu,
  FolderOpen,
  Images,
  Play,
  RefreshCcw,
  SlidersHorizontal,
  Square,
  Terminal,
} from "lucide-react";
import { backend } from "../lib/backend";
import {
  designAnimaTraining,
  trainingActive,
  type AnimaLoraKind,
  type AnimaRequest,
  type AnimaRun,
  type AnimaTrainingStrength,
} from "../lib/animaTraining";
import type { ImageJob } from "../types";

const MEMORY_KEY = "lora-caption-studio.anima-designer.v1";
const phases = {
  preparing: "准备数据集",
  preprocessing: "预处理",
  training: "训练中",
  stopping: "正在停止",
  stopped: "已停止",
  completed: "训练完成",
  failed: "训练失败",
};
type Settings = Omit<AnimaRequest, "imagePaths" | "epochs" | "repeats"> & {
  imageCount: number;
  kind: AnimaLoraKind;
  strength: AnimaTrainingStrength;
};
type Source = "list" | "selected" | "folder" | "estimate";
type PathField = "trainerDir" | "outputDir" | "dit" | "qwen3" | "vae";
interface Props {
  jobs?: ImageJob[];
  currentDatasetCount?: number;
  captioning?: boolean;
  onRunningChange?: (running: boolean) => void;
  onPostprocess?: (path: string) => void;
  onPreview?: (job: ImageJob) => void;
}

function settings(count: number): Settings {
  const defaults: Settings = {
    trainerDir: "",
    outputDir: "",
    outputName: "anima_lora",
    dit: "",
    qwen3: "",
    vae: "",
    imageCount: count || 30,
    batchSize: 2,
    accumulation: 1,
    kind: "character",
    strength: "balanced",
    preset: "default",
    resolution: 1024,
    rank: 32,
    alpha: 128,
    learningRate: 0.00005,
    saveEvery: 1,
  };
  try {
    const stored = JSON.parse(localStorage.getItem(MEMORY_KEY) ?? "{}");
    const restored = Object.fromEntries(
      Object.entries(defaults).map(([key, value]) => {
        const saved = stored?.[key];
        const valid = typeof saved === typeof value && (typeof value !== "number" || (Number.isFinite(saved) && saved > 0));
        return [key, valid ? saved : value];
      }),
    ) as Settings;
    if (!["character", "style", "concept", "pose"].includes(restored.kind)) restored.kind = defaults.kind;
    if (!["balanced", "strong", "conservative"].includes(restored.strength)) restored.strength = defaults.strength;
    if (restored.preset !== "low_vram") restored.preset = "default";
    return restored;
  } catch {
    return defaults;
  }
}

function LossChart({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const min = Math.min(...values);
  const span = Math.max(...values) - min;
  const points = values
    .map((v, i) => [(i * 320) / (values.length - 1), span ? 54 - ((v - min) * 50) / span : 29].join(","))
    .join(" ");
  return (
    <svg className="anima-chart" viewBox="0 0 320 58" preserveAspectRatio="none" role="img" aria-label="近期 Loss">
      <polygon points={"0,58 " + points + " 320,58"} fill="currentColor" opacity="0.09" />
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function RunMonitor({
  run,
  copied,
  copy,
  onStop,
  onPostprocess,
}: {
  run: AnimaRun;
  copied: boolean;
  copy: (text: string) => void;
  onStop?: () => void;
  onPostprocess?: Props["onPostprocess"];
}) {
  const stream = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (stream.current && follow.current) stream.current.scrollTop = stream.current.scrollHeight;
  }, [run.logs]);
  const preparing = run.phase === "preparing";
  const total = preparing ? run.images : run.totalSteps;
  const done = preparing ? run.prepared : run.step;
  return (
    <section className="anima-monitor">
      <header>
        <Terminal size={16} />
        <h2>运行日志</h2>
        <span className="anima-run-name">{run.name}</span>
      </header>
      <div className="anima-progress" role="status">
        <b>{phases[run.phase]}</b>
        {!!total && (
          <span>
            {done} / {total} {preparing ? "张" : "步"}
          </span>
        )}
      </div>
      {trainingActive(run) && <progress aria-label="训练进度" value={total ? done : undefined} max={total || 1} />}
      {(run.loss != null || run.vram != null) && (
        <div className="anima-progress">
          {run.loss != null && <span>Loss {run.loss.toFixed(5)}</span>}
          {run.vram != null && <span>显存 {run.vram.toFixed(1)} GB</span>}
        </div>
      )}
      <LossChart values={run.losses} />
      {run.error && (
        <p className="anima-error" role="alert">
          {run.error}
        </p>
      )}
      {run.directory && (
        <button
          type="button"
          className="anima-output"
          title={run.directory}
          aria-label="复制训练目录"
          onClick={() => copy(run.directory!)}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
          <span>{copied ? "已复制训练目录" : run.directory}</span>
        </button>
      )}
      {trainingActive(run) && (
        <button type="button" className="button stop" disabled={!onStop || run.phase === "stopping"} onClick={onStop}>
          <Square size={15} />
          停止训练
        </button>
      )}
      {run.phase === "completed" && run.checkpoint && onPostprocess && (
        <button type="button" className="button primary" title={run.checkpoint} onClick={() => onPostprocess(run.checkpoint!)}>
          <Check size={15} />
          送入后处理
        </button>
      )}
      {!!run.logs.length && (
        <pre
          ref={stream}
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 32;
          }}
        >
          {run.logs.join("\n")}
        </pre>
      )}
    </section>
  );
}

export function AnimaTrainingDesigner({
  jobs = [],
  currentDatasetCount = 0,
  captioning,
  onRunningChange,
  onPostprocess,
  onPreview,
}: Props) {
  const [form, setForm] = useState(() => settings(currentDatasetCount));
  const [source, setSource] = useState<Source>(() =>
    jobs.some((j) => j.selected) ? "selected" : jobs.length ? "list" : "estimate",
  );
  const [folder, setFolder] = useState("");
  const [folderJobs, setFolderJobs] = useState<ImageJob[]>([]);
  const [recursive, setRecursive] = useState(false);
  const [manual, setManual] = useState<{ epochs: number; repeats: number }>();
  const [run, setRun] = useState<AnimaRun | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [copied, setCopied] = useState<"parameters" | "directory">();
  const active = trainingActive(run);
  const locked = active || pending;
  const selected = useMemo(() => jobs.filter((j) => j.selected), [jobs]);
  const candidates = source === "selected" ? selected : source === "list" ? jobs : source === "folder" ? folderJobs : [];
  const usable = useMemo(() => candidates.filter((job) => job.caption.trim()), [candidates]);
  const paths = useMemo(() => usable.map((job) => job.imagePath), [usable]);
  const previews = usable.slice(0, 6).filter((job) => job.thumbnail);
  const estimating = source === "estimate";
  const count = estimating ? form.imageCount : paths.length;
  const { imageCount, strength, kind, ...options } = form;
  const { batchSize, accumulation } = options;
  const plan = useMemo(
    () => designAnimaTraining({ imageCount: count || 1, batchSize, accumulation, kind, strength }),
    [count, batchSize, accumulation, kind, strength],
  );
  const { epochs, repeats } = manual ?? plan;
  const steps = Math.ceil((count * repeats) / (batchSize * accumulation)) * epochs;
  const patch = (values: Partial<Settings>) => setForm((current) => ({ ...current, ...values }));

  useEffect(() => {
    try {
      localStorage.setItem(MEMORY_KEY, JSON.stringify(form));
    } catch {
      setError("无法保存训练设置");
    }
  }, [form]);
  useEffect(() => {
    onRunningChange?.(active);
  }, [active, onRunningChange]);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window) || (run && !active)) return;
    let disposed = false;
    let timer: number;
    async function refresh() {
      try {
        const latest = await backend.animaTrainingStatus();
        if (disposed) return;
        setRun(latest);
        setPollError("");
        if (!trainingActive(latest)) return;
      } catch (e) {
        if (disposed) return;
        setPollError("读取训练状态失败，正在重试");
      }
      timer = window.setTimeout(refresh, 800);
    }
    void refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [run?.id, active]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(undefined), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function act(action: () => Promise<void>) {
    setError("");
    setPending(true);
    try {
      if (!("__TAURI_INTERNALS__" in window)) throw new Error("请在桌面应用中运行训练");
      await action();
    } catch (e) {
      setError(String(e));
    } finally {
      setPending(false);
    }
  }

  async function copy(text: string, target: "parameters" | "directory") {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(target);
    } catch {
      setError("无法写入剪贴板");
    }
  }

  async function scan(path: string, includeSubfolders: boolean) {
    const entries = await backend.scanFolderJobs(path, includeSubfolders);
    setFolder(path);
    setRecursive(includeSubfolders);
    setFolderJobs(entries);
    if (onPreview) {
      const previewPaths = entries
        .filter((job) => job.caption.trim())
        .slice(0, 6)
        .map((job) => job.imagePath);
      if (previewPaths.length)
        void backend
          .loadThumbnails(previewPaths)
          .then((thumbnails) => {
            setFolderJobs((current) =>
              current !== entries
                ? current
                : current.map((job) => (thumbnails[job.imagePath] ? { ...job, thumbnail: thumbnails[job.imagePath] } : job)),
            );
          })
          .catch(() => setError("训练集缩略图加载失败"));
    }
    setSource("folder");
    setManual(undefined);
  }

  async function browse(field: PathField) {
    const path =
      field === "trainerDir" || field === "outputDir" ? await backend.selectFolderPath() : await backend.selectAnimaWeights();
    if (!path) return;
    if (field !== "trainerDir") return patch({ [field]: path });
    patch({ trainerDir: "" });
    const defaults = await backend.inspectAnimaTrainer(path);
    patch({
      trainerDir: path,
      outputDir: form.trainerDir && form.trainerDir !== path ? defaults.outputDir : form.outputDir || defaults.outputDir,
      dit: defaults.dit ?? "",
      vae: defaults.vae ?? "",
      qwen3: defaults.qwen3 ?? "",
    });
  }

  function pathField(field: PathField, label: string) {
    return (
      <div className="anima-path">
        <label htmlFor={field}>{label}</label>
        <input
          id={field}
          title={form[field]}
          readOnly={field === "trainerDir"}
          required
          value={form[field]}
          placeholder={
            field === "trainerDir" ? "选择 anima_lora 目录" : field === "outputDir" ? "选择输出目录" : "选择 .safetensors"
          }
          onChange={(e) => patch({ [field]: e.target.value })}
        />
        <button
          type="button"
          className="icon-button mini"
          aria-label={"选择" + label}
          onClick={() => void act(() => browse(field))}
        >
          <FolderOpen size={16} />
        </button>
      </div>
    );
  }

  function numberField(label: string, value: number, update: (value: number) => void, max: number, min = 1) {
    return (
      <label>
        {label}
        <input
          type="number"
          min={min}
          max={max}
          step={min === 1 ? 1 : "any"}
          required
          aria-label={"Anima " + label}
          value={value || ""}
          onChange={(e) => update(Number(e.target.value))}
        />
      </label>
    );
  }

  const missing = [!form.dit && "DiT", !form.qwen3 && "Qwen3", !form.vae && "VAE"].filter(Boolean);
  const ready =
    !estimating &&
    !!(
      paths.length &&
      form.trainerDir &&
      form.outputDir &&
      form.outputName.trim() &&
      form.dit &&
      form.vae &&
      form.qwen3 &&
      !captioning &&
      !pollError
    );
  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (locked || !ready) return;
    void act(async () => {
      const started = await backend.startAnimaTraining({ ...options, imagePaths: paths, epochs, repeats });
      setRun(started);
    });
  }

  const fragment = [
    "network_dim = " + form.rank,
    "network_alpha = " + form.alpha,
    "learning_rate = " + form.learningRate,
    "gradient_accumulation_steps = " + form.accumulation,
    "max_train_epochs = " + epochs,
    "save_every_n_epochs = " + form.saveEvery,
    "",
    "[[datasets]]",
    "batch_size = " + batchSize,
    "  [[datasets.subsets]]",
    "  num_repeats = " + repeats,
    "  recursive = true",
  ].join("\n");

  return (
    <form className="anima-page" onSubmit={submit}>
      <fieldset className="anima-setup" disabled={locked}>
        <section>
          <header>
            <Images size={17} />
            <h2>训练集</h2>
            {!estimating && (
              <span className="anima-count">
                {paths.length} 张可用
                {candidates.length > paths.length && " · " + (candidates.length - paths.length) + " 张无标签"}
              </span>
            )}
          </header>
          <div className="anima-source">
            <select
              aria-label="训练集来源"
              value={source}
              onChange={(e) => {
                setSource(e.target.value as Source);
                setManual(undefined);
              }}
            >
              <option value="list">打标列表（{jobs.length}）</option>
              <option value="selected">已勾选（{selected.length}）</option>
              <option value="folder">本地文件夹</option>
              <option value="estimate">手动估算</option>
            </select>
            {estimating && numberField("图片数量", imageCount, (imageCount) => patch({ imageCount }), 100000)}
            <button
              type="button"
              className="button ghost small"
              onClick={() =>
                void act(async () => {
                  const path = await backend.selectFolderPath();
                  if (path) await scan(path, recursive);
                })
              }
            >
              <FolderOpen size={15} />
              选择训练集
            </button>
          </div>
          {source === "folder" && (
            <div className="anima-folder">
              <span title={folder}>{folder}</span>
              <label className="check compact">
                <input
                  type="checkbox"
                  checked={recursive}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    if (folder) void act(() => scan(folder, checked));
                    else setRecursive(checked);
                  }}
                />
                包含子文件夹
              </label>
              {folder && (
                <button
                  type="button"
                  className="icon-button mini"
                  aria-label="重新扫描训练集"
                  onClick={() => void act(() => scan(folder, recursive))}
                >
                  <RefreshCcw size={14} />
                </button>
              )}
            </div>
          )}
          {previews.length > 0 && onPreview && (
            <div className="anima-previews">
              {previews.map((job) => (
                <button
                  type="button"
                  key={job.id}
                  title={job.fileName}
                  aria-label={"预览 " + job.fileName}
                  onClick={() => onPreview(job)}
                >
                  <img alt="" src={job.thumbnail} />
                </button>
              ))}
            </div>
          )}
        </section>

        <section>
          <header>
            <Cpu size={17} />
            <h2>训练环境</h2>
          </header>
          {pathField("trainerDir", "训练器")}
          {pathField("dit", "Anima DiT")}
          {pathField("qwen3", "Qwen3")}
          {pathField("vae", "VAE")}
          {pathField("outputDir", "输出目录")}
          {form.trainerDir && missing.length > 0 && (
            <p className="anima-error" role="alert">
              请选择 {missing.join("、")} 权重
            </p>
          )}
        </section>

        <section>
          <header>
            <SlidersHorizontal size={17} />
            <h2>训练参数</h2>
          </header>
          <div className="anima-fields">
            <label className="anima-wide">
              模型名称
              <input required value={form.outputName} onChange={(e) => patch({ outputName: e.target.value })} />
            </label>
            <label>
              显存预设
              <select value={form.preset} onChange={(e) => patch({ preset: e.target.value as Settings["preset"] })}>
                <option value="default">标准</option>
                <option value="low_vram">低显存</option>
              </select>
            </label>
            <label>
              分辨率
              <select value={form.resolution} onChange={(e) => patch({ resolution: Number(e.target.value) })}>
                {[512, 768, 896, 1024, 1280, 1536].map((size) => (
                  <option key={size}>{size}</option>
                ))}
              </select>
            </label>
            {numberField("Rank", form.rank, (rank) => patch({ rank }), 512)}
            {numberField("Alpha", form.alpha, (alpha) => patch({ alpha }), 4096)}
            {numberField("学习率", form.learningRate, (learningRate) => patch({ learningRate }), 1, 1e-9)}
            {numberField("保存间隔（轮）", form.saveEvery, (saveEvery) => patch({ saveEvery }), epochs)}
          </div>
        </section>
      </fieldset>

      <div className="anima-side">
        {run && (
          <RunMonitor
            key={run.id}
            run={run}
            copied={copied === "directory"}
            copy={(text) => void copy(text, "directory")}
            onPostprocess={onPostprocess}
            onStop={pending ? undefined : () => void act(() => backend.stopAnimaTraining(run.id))}
          />
        )}
        <section className="anima-plan">
          <header>
            <Activity size={17} />
            <h2>训练计划</h2>
            <button type="button" className="text-button" disabled={!manual || locked} onClick={() => setManual(undefined)}>
              <RefreshCcw size={13} />
              {manual ? "恢复推荐" : "自动推荐"}
            </button>
          </header>
          <fieldset className="anima-fields" disabled={locked}>
            <label>
              LoRA 类型
              <select
                aria-label="Anima LoRA 类型"
                value={kind}
                onChange={(e) => {
                  patch({ kind: e.target.value as AnimaLoraKind });
                  setManual(undefined);
                }}
              >
                <option value="character">角色</option>
                <option value="style">画风</option>
                <option value="concept">服装 / 物件 / 概念</option>
                <option value="pose">姿态 / 构图</option>
              </select>
            </label>
            <label>
              训练强度
              <select
                aria-label="Anima 训练强度"
                value={strength}
                onChange={(e) => {
                  patch({ strength: e.target.value as AnimaTrainingStrength });
                  setManual(undefined);
                }}
              >
                <option value="conservative">保守</option>
                <option value="balanced">均衡</option>
                <option value="strong">加强</option>
              </select>
            </label>
            {numberField("Batch Size", batchSize, (batchSize) => patch({ batchSize }), 64)}
            {numberField("梯度累积", accumulation, (accumulation) => patch({ accumulation }), 128)}
            {numberField("Epoch", epochs, (epochs) => setManual({ epochs, repeats }), 1000)}
            {numberField("Repeat", repeats, (repeats) => setManual({ epochs, repeats }), 1000)}
          </fieldset>
          <div className="anima-estimate">
            <span>
              预计步数<b>{Number.isFinite(steps) && steps > 0 ? steps.toLocaleString() : "—"}</b>
            </span>
            <span>
              每张训练次数<b>{epochs * repeats}</b>
            </span>
            <span>
              有效批量<b>{batchSize * accumulation}</b>
            </span>
          </div>
          <div className="anima-actions">
            <button type="button" className="button ghost" onClick={() => void copy(fragment, "parameters")}>
              {copied === "parameters" ? <Check size={15} /> : <Copy size={15} />}
              {copied === "parameters" ? "已复制" : "复制参数"}
            </button>
            {!active && (
              <button type="submit" className="button primary" disabled={!ready || pending}>
                <Play size={15} fill="currentColor" />
                开始训练
              </button>
            )}
          </div>
          {error && (
            <p className="anima-error" role="alert">
              {error}
            </p>
          )}
          {pollError && (
            <p className="anima-error" role="alert">
              {pollError}
            </p>
          )}
          {!active && captioning && <p className="anima-notice">打标任务进行中</p>}
          {estimating && !active && <p className="anima-notice">选择训练集后可启动训练</p>}
          {!estimating && !paths.length && <p className="anima-notice">未找到带标签的图片</p>}
        </section>
      </div>
    </form>
  );
}
