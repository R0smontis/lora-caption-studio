//! Anima runs in its own virtual environment. Each run has its own inputs,
//! caches and checkpoint directory, including when two images have the same stem.
use crate::{file_ops, storage::redact};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashSet, VecDeque},
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
    thread,
    time::Duration,
};
use tauri::State;
use uuid::Uuid;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainingRequest {
    trainer_dir: PathBuf,
    output_dir: PathBuf,
    output_name: String,
    image_paths: Vec<PathBuf>,
    dit: PathBuf,
    qwen3: PathBuf,
    vae: PathBuf,
    preset: String,
    resolution: u32,
    rank: u32,
    alpha: u32,
    learning_rate: f64,
    batch_size: u32,
    accumulation: u32,
    epochs: u32,
    repeats: u32,
    save_every: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Preparing,
    Preprocessing,
    Training,
    Stopping,
    Stopped,
    Completed,
    Failed,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainingStatus {
    id: String,
    phase: Phase,
    directory: Option<PathBuf>,
    checkpoint: Option<PathBuf>,
    losses: VecDeque<f64>,
    name: String,
    images: usize,
    prepared: usize,
    total_steps: u64,
    step: u64,
    loss: Option<f64>,
    vram: Option<f64>,
    error: Option<String>,
    logs: VecDeque<String>,
}

impl TrainingStatus {
    fn active(&self) -> bool {
        matches!(
            self.phase,
            Phase::Preparing | Phase::Preprocessing | Phase::Training | Phase::Stopping
        )
    }

    fn log(&mut self, line: &str) {
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        if self.logs.len() >= 100 {
            self.logs.pop_front();
        }
        self.logs
            .push_back(redact(line).chars().take(600).collect());
    }

    fn progress(&mut self, event: &Value) {
        match event["ev"].as_str() {
            Some("run_start") => self.total_steps = event["total_steps"].as_u64().unwrap_or(0),
            Some("step") => {
                self.step = event["global_step"].as_u64().unwrap_or(self.step);
                if let Some(loss) = ["loss/current", "loss", "loss/average", "avr_loss"]
                    .iter()
                    .find_map(|key| event[*key].as_f64())
                {
                    self.loss = Some(loss);
                    if self.losses.len() >= 160 {
                        self.losses.pop_front();
                    }
                    self.losses.push_back(loss);
                }
                self.vram = event["vram_gb"].as_f64().or(self.vram);
            }
            Some("run_end") => {
                self.step = event["final_step"].as_u64().unwrap_or(self.step);
                if event["status"] != "ok" {
                    self.error = Some(redact(event["error"].as_str().unwrap_or("训练器提前退出")));
                }
            }
            _ => {}
        }
    }
}

type Job = Arc<Mutex<TrainingStatus>>;

#[derive(Default)]
pub struct AnimaRuntime(Mutex<Option<Job>>);

impl AnimaRuntime {
    pub(crate) fn active(&self) -> bool {
        self.0
            .lock()
            .as_ref()
            .is_some_and(|job| job.lock().active())
    }

    fn reserve(&self, request: &TrainingRequest) -> Result<Job, String> {
        let mut slot = self.0.lock();
        if slot.as_ref().is_some_and(|job| job.lock().active()) {
            return Err("已有训练任务正在运行".into());
        }
        let status = TrainingStatus {
            id: Uuid::new_v4().to_string(),
            phase: Phase::Preparing,
            name: request.output_name.clone(),
            images: request.image_paths.len(),
            directory: None,
            checkpoint: None,
            losses: VecDeque::new(),
            prepared: 0,
            total_steps: 0,
            step: 0,
            loss: None,
            vram: None,
            error: None,
            logs: VecDeque::new(),
        };
        let job = Arc::new(Mutex::new(status));
        *slot = Some(job.clone());
        Ok(job)
    }

    fn stop(&self, id: &str) -> Result<(), String> {
        let slot = self.0.lock();
        let mut status = slot.as_ref().ok_or("没有训练任务")?.lock();
        if status.id != id {
            return Err("训练任务已更换".into());
        }
        if status.active() {
            status.phase = Phase::Stopping;
        }
        Ok(())
    }
}

// Keep the tagger's private CUDA and model search paths out of Anima.
static TRAINER_ENV: std::sync::LazyLock<Vec<(&str, Option<std::ffi::OsString>)>> =
    std::sync::LazyLock::new(|| {
        [
            "PATH",
            "HF_HOME",
            "HUGGINGFACE_HUB_CACHE",
            "CUDA_CACHE_PATH",
            "ORT_DYLIB_PATH",
        ]
        .into_iter()
        .map(|key| (key, std::env::var_os(key)))
        .collect()
    });

pub(crate) fn capture_environment() {
    std::sync::LazyLock::force(&TRAINER_ENV);
}

fn python_path(root: &Path) -> PathBuf {
    // The uv python.exe trampoline can lose CREATE_NO_WINDOW on re-exec.
    root.join(if cfg!(windows) {
        ".venv/Scripts/pythonw.exe"
    } else {
        ".venv/bin/python"
    })
}

fn validate_trainer(root: &Path) -> Result<(), String> {
    if !root.is_absolute() || !root.is_dir() {
        return Err("请选择 anima_lora 根目录".into());
    }
    for path in [
        "tasks.py",
        "train.py",
        "configs/base.toml",
        "configs/methods/lora.toml",
        "configs/presets.toml",
        "scripts/tasks/preprocess.py",
    ] {
        if !root.join(path).is_file() {
            return Err(format!("训练器缺少 {path}"));
        }
    }
    let preprocess =
        fs::read_to_string(root.join("scripts/tasks/preprocess.py")).map_err(|e| e.to_string())?;
    if !preprocess.contains("def cmd_preprocess_config(") {
        return Err("训练器缺少 preprocess-config，请更新 anima_lora".into());
    }
    if !python_path(root).is_file() {
        return Err("未找到训练器的 .venv，请先完成 anima_lora 环境安装".into());
    }
    Ok(())
}

impl TrainingRequest {
    fn validate(&self) -> Result<(), String> {
        if self.image_paths.is_empty() {
            return Err("请选择带有标签的训练图片".into());
        }
        let name = self.output_name.as_str();
        if name.is_empty()
            || name.len() > 128
            || name.starts_with('-')
            || !name
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
            || matches!(
                name.to_ascii_uppercase().as_str(),
                "CON" | "PRN" | "AUX" | "NUL"
            )
            || (name.len() == 4
                && (name.to_ascii_uppercase().starts_with("COM")
                    || name.to_ascii_uppercase().starts_with("LPT"))
                && name.as_bytes()[3].is_ascii_digit())
        {
            return Err("模型名称仅可使用文字、数字、下划线和连字符，请避开系统保留名".into());
        }
        if !matches!(self.preset.as_str(), "default" | "low_vram")
            || !matches!(self.resolution, 512 | 768 | 896 | 1024 | 1280 | 1536)
            || !(1..=512).contains(&self.rank)
            || !(1..=4096).contains(&self.alpha)
            || !(1e-9..=1.0).contains(&self.learning_rate)
            || !(1..=64).contains(&self.batch_size)
            || !(1..=128).contains(&self.accumulation)
            || !(1..=1000).contains(&self.epochs)
            || !(1..=1000).contains(&self.repeats)
            || !(1..=self.epochs).contains(&self.save_every)
        {
            return Err("训练参数超出范围，请检查数值和保存间隔".into());
        }
        validate_trainer(&self.trainer_dir)?;
        if !self.output_dir.is_absolute() || (self.output_dir.exists() && !self.output_dir.is_dir())
        {
            return Err("请选择有效的输出目录".into());
        }
        for (label, path) in [
            ("Anima DiT", &self.dit),
            ("Qwen3", &self.qwen3),
            ("VAE", &self.vae),
        ] {
            if !path.is_absolute()
                || !path.is_file()
                || !path
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("safetensors"))
                || crate::safetensors::inspect(path).tensor_count == 0
            {
                return Err(format!("{label} 权重无效，请选择 .safetensors 文件"));
            }
        }
        Ok(())
    }

    fn commands(&self, dir: &Path) -> [Command; 2] {
        let dataset = dir.join("dataset.toml");
        let command = |script: &str| {
            let mut cmd = Command::new(python_path(&self.trainer_dir));
            for (key, value) in TRAINER_ENV.iter() {
                if let Some(v) = value {
                    cmd.env(key, v);
                } else {
                    cmd.env_remove(key);
                }
            }
            cmd.current_dir(&self.trainer_dir)
                .arg("-u")
                .arg(script)
                .env("PYTHONUTF8", "1")
                .env("PYTHONIOENCODING", "utf-8")
                .env("ANIMA_HOME", &self.trainer_dir)
                .env("ANIMA_RUN_MODE", "inline")
                .env("ANIMA_DIT", &self.dit)
                .env("ANIMA_VAE", &self.vae)
                .env("ANIMA_TEXT_ENCODER", &self.qwen3)
                .env_remove("CONFIG_FILE")
                .env_remove("PYTHONHOME")
                .env_remove("PYTHONPATH")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
            }
            cmd
        };
        let mut preprocess = command("tasks.py");
        preprocess
            .args(["preprocess-config", "--dataset_config"])
            .arg(&dataset)
            .arg("--src")
            .arg(dir.join("source"))
            .arg("--dit")
            .arg(&self.dit)
            .arg("--qwen3")
            .arg(&self.qwen3)
            .arg("--vae")
            .arg(&self.vae)
            .arg("--target_res")
            .arg(self.resolution.to_string());
        let mut train = command("train.py");
        train
            .args(["--method", "lora", "--preset", &self.preset])
            .arg("--dataset_config")
            .arg(dataset)
            .arg("--pretrained_model_name_or_path")
            .arg(&self.dit)
            .arg("--qwen3")
            .arg(&self.qwen3)
            .arg("--vae")
            .arg(&self.vae)
            .arg("--output_dir")
            .arg(dir.join("checkpoints"))
            .arg("--output_name")
            .arg(&self.output_name)
            .arg("--logging_dir")
            .arg(dir.join("logs"))
            .arg("--progress_jsonl")
            .arg(dir.join("progress.jsonl"))
            .arg("--network_dim")
            .arg(self.rank.to_string())
            .arg("--network_alpha")
            .arg(self.alpha.to_string())
            .arg("--learning_rate")
            .arg(self.learning_rate.to_string())
            .arg("--gradient_accumulation_steps")
            .arg(self.accumulation.to_string())
            .arg("--max_train_epochs")
            .arg(self.epochs.to_string())
            .arg("--save_every_n_epochs")
            .arg(self.save_every.to_string());
        [preprocess, train]
    }
}

fn dataset_toml(dir: &Path, batch_size: u32, repeats: u32) -> Result<String, String> {
    let image_dir = dir.join("resized");
    let cache_dir = dir.join("cache");
    let config = toml::toml! {
        [general]
        caption_extension = ".txt"
        [[datasets]]
        batch_size = (batch_size as i64)
        [[datasets.subsets]]
        image_dir = (image_dir.to_string_lossy().into_owned())
        cache_dir = (cache_dir.to_string_lossy().into_owned())
        num_repeats = (repeats as i64)
        recursive = true
    };
    toml::to_string_pretty(&config).map_err(|e| e.to_string())
}

fn stage(request: &TrainingRequest, dir: &Path, job: &Job) -> Result<(), String> {
    let source = dir.join("source");
    for name in ["source", "resized", "cache", "checkpoints", "logs"] {
        fs::create_dir(dir.join(name)).map_err(|e| format!("无法创建 {name} 目录：{e}"))?;
    }
    let mut seen = HashSet::new();
    for (index, path) in request.image_paths.iter().enumerate() {
        if job.lock().phase == Phase::Stopping {
            return Err("已停止".into());
        }
        if !path.is_absolute() || !path.is_file() || !file_ops::is_image(path) {
            return Err(format!("训练图片无效：{}", path.display()));
        }
        if !seen.insert(path.to_string_lossy().to_lowercase()) {
            return Err(format!("训练图片重复：{}", path.display()));
        }
        let caption = file_ops::read_text(&path.with_extension("txt"))?;
        if caption.trim().is_empty() || caption.contains('\0') {
            return Err(format!("同名标签缺失或无效：{}", path.display()));
        }
        let stem = source.join(format!("{index:06}"));
        let ext = path
            .extension()
            .unwrap()
            .to_string_lossy()
            .to_ascii_lowercase();
        if matches!(ext.as_str(), "bmp" | "tif" | "tiff") {
            image::open(path)
                .and_then(|image| image.save(stem.with_extension("png")))
                .map_err(|e| format!("转换 {} 失败：{e}", path.display()))?;
        } else {
            fs::copy(path, stem.with_extension(ext))
                .map_err(|e| format!("复制 {} 失败：{e}", path.display()))?;
        }
        fs::write(stem.with_extension("txt"), caption).map_err(|e| e.to_string())?;
        job.lock().prepared = index + 1;
    }
    let dataset = dataset_toml(dir, request.batch_size, request.repeats)?;
    fs::write(dir.join("dataset.toml"), dataset).map_err(|e| e.to_string())
}

// The parent can exit before its data loaders. Keeping the Windows job handle
// alive for exactly one stage also cleans them up if Studio itself is closed.
#[cfg(windows)]
fn contain(child: &std::process::Child) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::*;
    // SAFETY: the handle is checked and owned once, the limits buffer lives
    // through SetInformationJobObject, and child owns a valid process handle.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let handle = OwnedHandle::from_raw_handle(raw);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(handle)
    }
}

fn drain(stream: impl Read + Send + 'static, job: Job) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut line = Vec::new();
        let mut buffer = [0; 4096];
        let mut stream = stream;
        while let Ok(n) = stream.read(&mut buffer) {
            if n == 0 {
                break;
            }
            for &byte in &buffer[..n] {
                if matches!(byte, b'\r' | b'\n') {
                    if !line.is_empty() {
                        job.lock().log(&String::from_utf8_lossy(&line));
                        line.clear();
                    }
                } else if line.len() < 4096 {
                    line.push(byte);
                }
            }
        }
        job.lock().log(&String::from_utf8_lossy(&line));
    })
}

#[derive(Default)]
struct ProgressReader {
    reader: Option<BufReader<File>>,
    partial: Vec<u8>,
}

impl ProgressReader {
    fn poll(&mut self, path: &Path, job: &Job) {
        if self.reader.is_none() {
            self.reader = File::open(path).ok().map(BufReader::new);
        }
        let Some(reader) = &mut self.reader else {
            return;
        };
        // EOF can fall in the middle of a UTF-8 sequence or JSON record.
        while let Ok(n) = reader.read_until(b'\n', &mut self.partial) {
            if n == 0 || !self.partial.ends_with(b"\n") {
                break;
            }
            if let Ok(event) = serde_json::from_slice(&self.partial) {
                job.lock().progress(&event);
            }
            self.partial.clear();
        }
    }
}

fn run_stage(job: &Job, mut command: Command, phase: Phase, dir: &Path) -> Result<(), String> {
    {
        let mut status = job.lock();
        if status.phase == Phase::Stopping {
            return Err("已停止".into());
        }
        status.phase = phase;
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("启动训练器失败：{e}"))?;
    #[cfg(windows)]
    let tree = contain(&child).map_err(|e| {
        let _ = child.kill();
        let _ = child.wait();
        format!("无法管理训练进程：{e}")
    })?;
    let out = drain(child.stdout.take().unwrap(), job.clone());
    let err = drain(child.stderr.take().unwrap(), job.clone());
    let progress = dir.join("progress.jsonl");
    let mut reader = ProgressReader::default();
    let exit = loop {
        if job.lock().phase == Phase::Stopping {
            let _ = child.kill();
            break child.wait();
        }
        match child.try_wait() {
            Ok(Some(code)) => break Ok(code),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(e);
            }
            Ok(None) => {}
        }
        if phase == Phase::Training {
            reader.poll(&progress, job);
        }
        thread::sleep(Duration::from_millis(200));
    };
    #[cfg(windows)]
    drop(tree);
    let _ = out.join();
    let _ = err.join();
    if phase == Phase::Training {
        reader.poll(&progress, job);
    }
    let status = job.lock();
    if status.phase == Phase::Stopping {
        return Err("已停止".into());
    }
    if let Some(error) = &status.error {
        return Err(error.clone());
    }
    let exit = exit.map_err(|e| format!("读取训练进程失败：{e}"))?;
    if !exit.success() {
        let label = if phase == Phase::Preprocessing {
            "数据预处理"
        } else {
            "训练"
        };
        return Err(format!("{label}失败（{exit}），请查看运行日志"));
    }
    Ok(())
}

fn run(request: &TrainingRequest, job: &Job) -> Result<(), String> {
    request.validate()?;
    let dir = request.output_dir.join(format!(
        "{}-{}-{}",
        request.output_name,
        chrono::Local::now().format("%Y%m%d-%H%M%S"),
        &job.lock().id[..8]
    ));
    fs::create_dir_all(&request.output_dir)
        .and_then(|_| fs::create_dir(&dir))
        .map_err(|e| format!("无法创建训练目录：{e}"))?;
    job.lock().directory = Some(dir.clone());
    stage(request, &dir, job)?;
    let [preprocess, train] = request.commands(&dir);
    run_stage(job, preprocess, Phase::Preprocessing, &dir)?;
    run_stage(job, train, Phase::Training, &dir)?;
    let filename = format!("{}.safetensors", request.output_name);
    let found = walkdir::WalkDir::new(dir.join("checkpoints"))
        .max_depth(2)
        .into_iter()
        .filter_map(Result::ok)
        .find(|f| f.file_name() == filename.as_str() && f.file_type().is_file())
        .ok_or_else(|| format!("训练器已退出，未找到 {filename}"))?;
    let report = crate::safetensors::inspect(found.path());
    if let Some(error) = report.error {
        return Err(format!("模型校验失败：{error}"));
    }
    if report.tensor_count == 0 {
        return Err("模型中没有张量".into());
    }
    job.lock().checkpoint = Some(found.into_path());
    Ok(())
}

fn finish(job: &Job, result: Result<(), String>) {
    let mut status = job.lock();
    status.phase = if status.phase == Phase::Stopping {
        status.error = None;
        Phase::Stopped
    } else if let Err(reason) = result {
        status.error = Some(redact(&reason));
        Phase::Failed
    } else {
        Phase::Completed
    };
}

#[tauri::command]
pub async fn start_anima_training(
    runtime: State<'_, AnimaRuntime>,
    request: TrainingRequest,
) -> Result<TrainingStatus, String> {
    let job = runtime.reserve(&request)?;
    let initial = job.lock().clone();
    tauri::async_runtime::spawn(async move {
        let worker = job.clone();
        let result = tauri::async_runtime::spawn_blocking(move || run(&request, &worker))
            .await
            .unwrap_or_else(|e| Err(format!("训练线程异常：{e}")));
        finish(&job, result);
    });
    Ok(initial)
}

#[tauri::command]
pub fn anima_training_status(runtime: State<'_, AnimaRuntime>) -> Option<TrainingStatus> {
    runtime.0.lock().as_ref().map(|job| job.lock().clone())
}

#[tauri::command]
pub fn stop_anima_training(runtime: State<'_, AnimaRuntime>, id: String) -> Result<(), String> {
    runtime.stop(&id)
}

#[tauri::command]
pub async fn select_anima_weights() -> Option<PathBuf> {
    rfd::AsyncFileDialog::new()
        .add_filter("Safetensors", &["safetensors"])
        .pick_file()
        .await
        .map(|f| f.path().to_path_buf())
}

// Read only model path overrides. Never execute .env or send other keys to the UI.
fn dotenv_path(contents: &str, key: &str) -> Option<String> {
    contents.lines().find_map(|line| {
        let (name, value) = line.trim().split_once('=')?;
        if name.trim() != key {
            return None;
        }
        let value = value.trim();
        let unquoted = ['"', '\'']
            .into_iter()
            .find_map(|quote| value.strip_prefix(quote)?.strip_suffix(quote));
        Some(unquoted.unwrap_or(value).to_owned())
    })
}

fn trainer_paths(trainer_dir: &Path) -> Result<Value, String> {
    validate_trainer(trainer_dir)?;
    let config =
        fs::read_to_string(trainer_dir.join("configs/base.toml")).map_err(|e| e.to_string())?;
    let base: toml::Table =
        toml::from_str(&config).map_err(|e| format!("无法解析 base.toml：{e}"))?;
    let expand = |path: PathBuf| {
        if let (Ok(tail), Some(home)) = (path.strip_prefix("~"), std::env::home_dir()) {
            home.join(tail)
        } else {
            trainer_dir.join(path)
        }
    };
    let mut files = Vec::new();
    for file in std::env::var_os("ANIMA_DOTENV")
        .map(PathBuf::from)
        .map(expand)
        .into_iter()
        .chain([trainer_dir.join(".env")])
    {
        if file.is_file() {
            files.push(
                fs::read_to_string(&file)
                    .map_err(|e| format!("读取 {} 失败：{e}", file.display()))?,
            );
        }
    }
    let path = |env: &str, key: &str, fallback: &str| {
        let override_path = std::env::var(env)
            .ok()
            .or_else(|| files.iter().find_map(|s| dotenv_path(s, env)));
        let path = override_path
            .as_deref()
            .filter(|v| !v.is_empty())
            .or_else(|| base.get(key)?.as_str())
            .filter(|v| !v.is_empty())
            .unwrap_or(fallback);
        let file = expand(PathBuf::from(path));
        file.is_file().then_some(file)
    };
    Ok(serde_json::json!({
        "dit": path("ANIMA_DIT", "pretrained_model_name_or_path", "models/diffusion_models/anima-base-v1.0.safetensors"),
        "qwen3": path("ANIMA_TEXT_ENCODER", "qwen3", "models/text_encoders/qwen_3_06b_base.safetensors"),
        "vae": path("ANIMA_VAE", "vae", "models/vae/qwen_image_vae.safetensors"),
        "outputDir": trainer_dir.join("output/caption-studio")
    }))
}

#[tauri::command]
pub async fn inspect_anima_trainer(trainer_dir: PathBuf) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || trainer_paths(&trainer_dir))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "anima_tests.rs"]
mod tests;
