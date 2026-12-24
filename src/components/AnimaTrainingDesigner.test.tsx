import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnimaTrainingDesigner } from "./AnimaTrainingDesigner";

import type { AnimaRun } from "../lib/animaTraining";
import { backend } from "../lib/backend";
import type { ImageJob } from "../types";

vi.mock("../lib/backend", () => ({
  backend: {
    selectFolderPath: vi.fn(),
    inspectAnimaTrainer: vi.fn(),
    scanFolderJobs: vi.fn(),
    startAnimaTraining: vi.fn(),
    animaTrainingStatus: vi.fn(),
    stopAnimaTraining: vi.fn(),
  },
}));

const MEMORY_KEY = "lora-caption-studio.anima-designer.v1";

describe("AnimaTrainingDesigner memory", () => {
  beforeEach(() => localStorage.clear());

  it("restores the last user inputs instead of replacing them with the current dataset count", () => {
    localStorage.setItem(MEMORY_KEY, JSON.stringify({ imageCount: 60, batchSize: 1, kind: "style", strength: "strong" }));
    render(<AnimaTrainingDesigner currentDatasetCount={12} />);
    expect(screen.getByLabelText("Anima 图片数量")).toHaveValue(60);
    expect(screen.getByLabelText("Anima Batch Size")).toHaveValue(1);
    expect(screen.getByLabelText("Anima LoRA 类型")).toHaveValue("style");
    expect(screen.getByLabelText("Anima 训练强度")).toHaveValue("strong");
  });

  it("writes changed inputs to persistent memory", () => {
    render(<AnimaTrainingDesigner />);
    fireEvent.change(screen.getByLabelText("Anima 图片数量"), { target: { value: "88" } });
    fireEvent.change(screen.getByLabelText("Anima Batch Size"), { target: { value: "4" } });
    expect(JSON.parse(localStorage.getItem(MEMORY_KEY) ?? "{}")).toEqual(
      expect.objectContaining({ imageCount: 88, batchSize: 4 }),
    );
  });
});

describe("Anima desktop workflow", () => {
  const image = (id: string, selected: boolean, caption: string): ImageJob => ({
    id,
    caption,
    selected,
    imagePath: id + ".png",
    captionPath: id + ".txt",
    fileName: id + ".png",
    status: "succeeded",
  });
  const jobs = [image("a", true, "blue"), image("b", true, " "), image("c", false, "orange")];
  const paths = { dit: "dit.safetensors", qwen3: "q.safetensors", vae: "vae.safetensors", outputDir: "out" };
  const running: AnimaRun = {
    id: "run-one",
    name: "demo",
    phase: "training",
    directory: "out/demo",
    checkpoint: null,
    images: 1,
    prepared: 1,
    step: 42,
    totalSteps: 100,
    loss: 0.125,
    losses: [0.15, 0.125],
    vram: 6.3,
    logs: ["training log"],
    error: null,
  };
  const start = () => screen.getByRole("button", { name: "开始训练" });
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.mocked(backend.animaTrainingStatus).mockResolvedValue(null);
    vi.mocked(backend.selectFolderPath).mockResolvedValue("trainer");
    vi.mocked(backend.inspectAnimaTrainer).mockResolvedValue(paths);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("sends only selected, captioned images with manual overrides and stops the current run", async () => {
    vi.mocked(backend.animaTrainingStatus).mockResolvedValueOnce(null).mockResolvedValue(running);
    vi.mocked(backend.startAnimaTraining).mockResolvedValue(running);
    render(<AnimaTrainingDesigner jobs={jobs} />);
    expect(screen.getByLabelText("训练集来源")).toHaveValue("selected");
    expect(screen.getByText(/1 张可用 · 1 张无标签/)).toBeInTheDocument();
    expect(start()).toBeDisabled();
    fireEvent.click(screen.getByLabelText("选择训练器"));
    await waitFor(() => expect(start()).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Anima 梯度累积"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Anima Epoch"), { target: { value: "7" } });
    fireEvent.change(screen.getByLabelText("Anima Repeat"), { target: { value: "6" } });
    fireEvent.click(start());
    await screen.findByText("训练中");
    expect(backend.startAnimaTraining).toHaveBeenCalledWith(
      expect.objectContaining({
        ...paths,
        trainerDir: "trainer",
        imagePaths: ["a.png"],
        accumulation: 3,
        epochs: 7,
        repeats: 6,
      }),
    );
    expect(screen.getByLabelText("Anima Repeat")).toBeDisabled();
    expect(screen.getByRole("progressbar")).toHaveAttribute("value", "42");
    expect(screen.getByRole("img", { name: "近期 Loss" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "停止训练" }));
    await waitFor(() => expect(backend.stopAnimaTraining).toHaveBeenCalledWith("run-one"));
  });

  it("rescans subfolders and disables estimates and concurrent captioning", async () => {
    localStorage.setItem(MEMORY_KEY, JSON.stringify({ trainerDir: "trainer", ...paths }));
    vi.mocked(backend.scanFolderJobs).mockResolvedValueOnce([]).mockResolvedValue(jobs);
    const { rerender } = render(<AnimaTrainingDesigner captioning />);
    expect(start()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "选择训练集" }));
    fireEvent.click(await screen.findByLabelText("包含子文件夹"));
    await waitFor(() => expect(backend.scanFolderJobs).toHaveBeenLastCalledWith("trainer", true));
    expect(await screen.findByText(/2 张可用 · 1 张无标签/)).toBeVisible();
    expect(start()).toBeDisabled();
    rerender(<AnimaTrainingDesigner />);
    expect(start()).toBeEnabled();
    fireEvent.change(screen.getByLabelText("训练集来源"), { target: { value: "estimate" } });
    expect(start()).toBeDisabled();
  });

  it("shows errors from the trainer without starting", async () => {
    vi.mocked(backend.inspectAnimaTrainer).mockRejectedValue("缺少 .venv");
    render(<AnimaTrainingDesigner jobs={jobs} />);
    fireEvent.click(screen.getByLabelText("选择训练器"));
    expect(await screen.findByRole("alert")).toHaveTextContent("缺少 .venv");
    expect(start()).toBeDisabled();
    expect(backend.startAnimaTraining).not.toHaveBeenCalled();
  });

  it("passes a verified checkpoint to postprocessing only on demand", async () => {
    vi.mocked(backend.animaTrainingStatus).mockResolvedValue({
      ...running,
      phase: "completed",
      checkpoint: "out/demo.safetensors",
    });
    const open = vi.fn();
    render(<AnimaTrainingDesigner jobs={jobs} onPostprocess={open} />);
    const button = await screen.findByRole("button", { name: "送入后处理" });
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(open).toHaveBeenCalledWith("out/demo.safetensors");
  });
});
