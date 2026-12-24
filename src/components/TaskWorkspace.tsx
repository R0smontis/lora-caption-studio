import { useMemo, useState } from "react";
import * as Dropdown from "@radix-ui/react-dropdown-menu";
import { Virtuoso, VirtuosoGrid } from "react-virtuoso";
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Cpu,
  Edit3,
  FileImage,
  FolderOpen,
  ImagePlus,
  LayoutGrid,
  List,
  RotateCcw,
  Search,
  Terminal,
  Trash2,
} from "lucide-react";
import { summarizeJobs } from "../lib/metrics";
import { TagFrequencyPanel } from "./TagFrequencyPanel";
import { LogPanel } from "./LogPanel";
import type { ImageJob, LogEntry } from "../types";

type Filter = "all" | "succeeded" | "revised" | "refused" | "failed" | "no_response";
type Sort = "name" | "revision" | "captionLength";
type Display = "list" | "grid" | "tags";

export function useJobFilters(jobs: ImageJob[]) {
  const [filter, setFilter] = useState<Filter>("all");
  const [sortKey, setSortKey] = useState<Sort>("name");
  const [sortAsc, setSortAsc] = useState(true);
  const [query, setQuery] = useState("");
  const [review, setReview] = useState("all");
  const [display, setDisplay] = useState<Display>("list");

  const visible = useMemo(() => {
    const filtered = searchJobs(jobs, query).filter((job) => {
      if (review === "reviewed" && !job.reviewed) return false;
      if (review === "unreviewed" && job.reviewed) return false;
      if (filter === "revised") return (job.revisionCount ?? 0) > 0;
      return filter === "all" || job.status === filter || (filter === "succeeded" && job.status === "revised");
    });
    return sortJobs(filtered, sortKey, sortAsc);
  }, [jobs, filter, review, query, sortKey, sortAsc]);

  function clearFilters() {
    setFilter("all");
    setReview("all");
    setQuery("");
  }
  return {
    filter,
    setFilter,
    sortKey,
    setSortKey,
    sortAsc,
    setSortAsc,
    query,
    setQuery,
    review,
    setReview,
    display,
    setDisplay,
    visible,
    clearFilters,
  };
}

interface Props {
  jobs: ImageJob[];
  selected: ImageJob[];
  filters: ReturnType<typeof useJobFilters>;
  running: boolean;
  training: boolean;
  logs: LogEntry[];
  onClearLogs: () => void;
  onSelect: (items: ImageJob[], checked: boolean) => void;
  onPreview: (job: ImageJob) => void;
  onOpen: (id: string) => void;
  onIgnoreError: (job: ImageJob) => void;
  onRetry: (items: ImageJob[]) => void;
  onTrain: () => void;
  onEdit: () => void;
  onClear: () => void;
  onImport: () => void;
}

export function TaskWorkspace({
  jobs,
  selected,
  filters: f,
  running,
  training,
  logs,
  onClearLogs,
  onSelect,
  onPreview,
  onOpen,
  onIgnoreError,
  onRetry,
  onTrain,
  onEdit,
  onClear,
  onImport,
}: Props) {
  const [logsOpen, setLogsOpen] = useState(false);
  const stats = useMemo(() => summarizeJobs(jobs), [jobs]);
  const done = stats.succeeded + stats.refused + stats.failed + stats.skipped + stats.noResponse + stats.cancelled;
  const last = logs[logs.length - 1];
  const statuses: [Filter, string, number][] = [
    ["all", "全部", jobs.length],
    ["succeeded", "完成", stats.succeeded],
    ["revised", "已修订", stats.revised],
    ["refused", "拒绝", stats.refused],
    ["failed", "错误", stats.failed],
  ];
  if (stats.noResponse || f.filter === "no_response") statuses.push(["no_response", "无响应", stats.noResponse]);
  const allSelected = !!f.visible.length && f.visible.every((j) => j.selected);
  const someSelected = !allSelected && f.visible.some((j) => j.selected);
  const exceptions = stats.failed + stats.refused + stats.noResponse;
  const renderJob = (_: number, job: ImageJob) => (
    <JobRow
      job={job}
      onSelect={(checked) => onSelect([job], checked)}
      onPreview={() => onPreview(job)}
      onOpen={() => onOpen(job.id)}
      onIgnoreError={onIgnoreError}
    />
  );
  return (
    <section className="dataset-pane">
      <header className="dataset-overview">
        <div className="dataset-progress">
          <span>
            图片进度{" "}
            <b>
              {done} / {jobs.length}
            </b>
          </span>
          <progress aria-label="图片进度" max={jobs.length || 1} value={done} />
        </div>
        <div title={"输入 " + stats.inputTokens + " · 输出 " + stats.outputTokens}>
          Token<b>{(stats.inputTokens + stats.outputTokens).toLocaleString()}</b>
        </div>
        <div>
          平均速度<b>{stats.averageTokensPerSecond == null ? "—" : stats.averageTokensPerSecond.toFixed(1) + " t/s"}</b>
        </div>
        <div>
          首字延迟<b>{stats.averageTtftMs == null ? "—" : Math.round(stats.averageTtftMs) + " ms"}</b>
        </div>
      </header>
      <div className="dataset-tools">
        <div className="dataset-view">
          <div className="filter-tabs">
            {statuses.map(([key, label, n]) => (
              <button
                key={key}
                aria-pressed={key === f.filter}
                className={key === f.filter ? "active" : ""}
                onClick={() => f.setFilter(key)}
              >
                {label} {n}
              </button>
            ))}
          </div>
          <div className="segmented dataset-display">
            {(
              [
                ["list", "列表", List],
                ["grid", "缩略图", LayoutGrid],
                ["tags", "标签词频", BarChart3],
              ] as const
            ).map(([value, label, Icon]) => (
              <button
                key={value}
                className={f.display === value ? "active" : ""}
                aria-label={label}
                title={label}
                aria-pressed={f.display === value}
                onClick={() => f.setDisplay(value)}
              >
                <Icon size={16} />
              </button>
            ))}
          </div>
        </div>
        <div className="dataset-search">
          <label>
            <Search size={15} />
            <input
              type="search"
              aria-label="搜索图片"
              placeholder="搜索文件名、路径或标签"
              value={f.query}
              onChange={(e) => f.setQuery(e.target.value)}
            />
          </label>
          <select aria-label="复核筛选" value={f.review} onChange={(e) => f.setReview(e.target.value)}>
            <option value="all">全部复核状态</option>
            <option value="reviewed">已复核</option>
            <option value="unreviewed">未复核</option>
          </select>
          <select
            aria-label="排序方式"
            disabled={f.display === "tags"}
            value={f.sortKey}
            onChange={(e) => f.setSortKey(e.target.value as Sort)}
          >
            <option value="name">文件名</option>
            <option value="revision">修订次数</option>
            <option value="captionLength">标签长度</option>
          </select>
          <button
            className="icon-button mini"
            disabled={f.display === "tags"}
            aria-label={f.sortAsc ? "升序" : "降序"}
            onClick={() => f.setSortAsc((v) => !v)}
          >
            {f.sortAsc ? <ArrowUp size={15} /> : <ArrowDown size={15} />}
          </button>
        </div>
        <div className="dataset-actions">
          <label className="check">
            <input
              type="checkbox"
              aria-label="全选当前筛选"
              ref={(el) => {
                if (el) el.indeterminate = someSelected;
              }}
              disabled={!f.visible.length}
              checked={allSelected}
              onChange={(e) => onSelect(f.visible, e.target.checked)}
            />
            {selected.length ? "已选 " + selected.length : "全选 " + f.visible.length}
          </label>
          <Dropdown.Root>
            <Dropdown.Trigger asChild>
              <button className="button small" disabled={running || !jobs.length}>
                <RotateCcw size={14} />
                重试
                <ChevronDown size={13} />
              </button>
            </Dropdown.Trigger>
            <Dropdown.Portal>
              <Dropdown.Content className="retry-menu" sideOffset={5}>
                <Dropdown.Item disabled={!selected.length} onSelect={() => onRetry(selected)}>
                  重试选中（{selected.length}）
                </Dropdown.Item>
                <Dropdown.Item disabled={!f.visible.length} onSelect={() => onRetry(f.visible)}>
                  重试筛选（{f.visible.length}）
                </Dropdown.Item>
                <Dropdown.Item
                  disabled={!exceptions}
                  onSelect={() => onRetry(jobs.filter((j) => ["failed", "refused", "no_response"].includes(j.status)))}
                >
                  重试异常（{exceptions}）
                </Dropdown.Item>
              </Dropdown.Content>
            </Dropdown.Portal>
          </Dropdown.Root>
          <button className="button ghost small" disabled={running || !jobs.length} onClick={onEdit}>
            <Edit3 size={14} />
            批量编辑
          </button>
          <button className="button secondary small" disabled={running || training || !jobs.length} onClick={onTrain}>
            <Cpu size={15} />
            送入训练
          </button>
          <button
            className="icon-button mini"
            disabled={running || !jobs.length}
            aria-label="清空列表"
            title="清空列表"
            onClick={() => {
              f.clearFilters();
              onClear();
            }}
          >
            <Trash2 size={15} />
          </button>
        </div>
      </div>
      <div className="dataset-body">
        {!f.visible.length ? (
          <div className="empty-state">
            <div className="empty-icon">
              <ImagePlus size={26} />
            </div>
            <h2>{jobs.length ? "没有匹配的图片" : "添加图片开始打标"}</h2>
            {jobs.length ? (
              <button className="button small" onClick={f.clearFilters}>
                清除筛选
              </button>
            ) : (
              <button className="button secondary" onClick={onImport}>
                <FolderOpen size={16} />
                选择图片文件夹
              </button>
            )}
          </div>
        ) : f.display === "tags" ? (
          <TagFrequencyPanel jobs={f.visible} />
        ) : f.display === "grid" ? (
          <VirtuosoGrid data={f.visible} computeItemKey={(_, j) => j.id} listClassName="image-grid" itemContent={renderJob} />
        ) : (
          <Virtuoso data={f.visible} computeItemKey={(_, j) => j.id} itemContent={renderJob} />
        )}
      </div>
      <button className="log-toggle" aria-expanded={logsOpen} onClick={() => setLogsOpen((value) => !value)}>
        <Terminal size={16} />
        运行日志
        <span className={last?.level} title={last?.message}>
          {last?.message}
        </span>
        <ChevronDown size={15} />
      </button>
      {logsOpen && <LogPanel logs={logs} onClear={onClearLogs} />}
    </section>
  );
}

const statusLabel: Record<ImageJob["status"], string> = {
  pending: "等待",
  running: "处理中",
  succeeded: "已完成",
  revised: "已修订",
  no_response: "无响应",
  refused: "疑似拒绝",
  failed: "失败",
  skipped: "已跳过",
  cancelled: "已取消",
};

/** 关键词搜索：匹配文件名、标签内容、路径与错误信息（大小写不敏感）。 */
export function searchJobs(jobs: ImageJob[], query: string): ImageJob[] {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return jobs;
  return jobs.filter(
    (job) =>
      job.fileName.toLocaleLowerCase().includes(q) ||
      job.caption.toLocaleLowerCase().includes(q) ||
      job.imagePath.toLocaleLowerCase().includes(q) ||
      (job.error ?? "").toLocaleLowerCase().includes(q),
  );
}

const byFileName = new Intl.Collator(undefined, { numeric: true });

/** 按 文件名 / 修订次数 / 标签字数 排序；同值回退文件名自然序。 */
export function sortJobs(jobs: ImageJob[], key: "name" | "revision" | "captionLength", asc: boolean): ImageJob[] {
  const list = [...jobs];
  const dir = asc ? 1 : -1;
  list.sort((a, b) => {
    if (key === "revision")
      return ((a.revisionCount ?? 0) - (b.revisionCount ?? 0)) * dir || byFileName.compare(a.fileName, b.fileName);
    if (key === "captionLength")
      return (a.caption.length - b.caption.length) * dir || byFileName.compare(a.fileName, b.fileName);
    return byFileName.compare(a.fileName, b.fileName) * dir;
  });
  return list;
}

function JobRow({
  job,
  onSelect,
  onPreview,
  onOpen,
  onIgnoreError,
}: {
  job: ImageJob;
  onSelect: (selected: boolean) => void;
  onPreview: () => void;
  onOpen: () => void;
  onIgnoreError: (job: ImageJob) => void;
}) {
  return (
    <article className={`job-row ${job.selected ? "selected" : ""}`}>
      <label className="row-check">
        <input
          type="checkbox"
          checked={job.selected}
          onChange={(e) => onSelect(e.target.checked)}
          aria-label={`选择 ${job.fileName}`}
        />
      </label>
      <button className="thumb-button" onClick={onPreview} aria-label={`查看大图 ${job.fileName}`} title="点击查看大图">
        {job.thumbnail ? (
          <img src={job.thumbnail} alt="" />
        ) : (
          <div className="thumb-placeholder">
            <FileImage size={20} />
          </div>
        )}
      </button>
      <div className="job-main">
        <button type="button" className="job-open" aria-label={"查看详情 " + job.fileName} onClick={onOpen} />
        <span className="job-title">
          <b>{job.fileName}</b>
          {job.reviewed ? <em className="reviewed-pill">{job.errorIgnored ? "已忽略" : "已复核"}</em> : null}
          {(job.revisionCount ?? 0) > 0 ? <em className="rev-count-pill">修订×{job.revisionCount}</em> : null}
          {job.status === "failed" && (job.error?.includes("大幅减少") || job.error?.includes("提示词被服务端拒绝")) ? (
            <button
              className="button mini"
              onClick={(e) => {
                e.stopPropagation();
                onIgnoreError(job);
              }}
            >
              {job.errorIgnored ? "已忽略" : "忽略错误"}
            </button>
          ) : null}
          <em className={`status-pill ${job.status}`}>{statusLabel[job.status]}</em>
        </span>
        <span className="caption-preview">
          {job.error && job.errorKind ? (
            <em className={`error-kind ${job.errorKind}`}>{ERROR_KIND_LABELS[job.errorKind] ?? job.errorKind}</em>
          ) : null}
          {job.caption || job.error || (job.status === "pending" ? "等待处理…" : "尚未生成标签")}
        </span>
        <small>{job.imagePath}</small>
      </div>
      <div className="job-metrics">
        <span>{job.metrics?.outputTokens == null ? "—" : `${job.metrics.outputTokens} tokens`}</span>
        <span>{job.metrics?.tokensPerSecond == null ? "—" : `${job.metrics.tokensPerSecond.toFixed(1)} t/s`}</span>
      </div>
      <button className="icon-button" onClick={onOpen} aria-label="查看详情">
        <ChevronRight size={17} />
      </button>
    </article>
  );
}

const ERROR_KIND_LABELS: Record<string, string> = {
  rate_limit: "限流",
  auth: "认证失败",
  quota: "额度用尽",
  transient: "网络错误",
  prompt_rejected: "提示词被拒",
  truncated: "响应截断",
  length_reduced: "长度骤减",
  empty_reply: "空响应",
  write_error: "写入失败",
  no_key: "无可用 Key",
  download_failed: "模型下载失败",
  fatal: "请求失败",
  cancelled: "已取消",
};
