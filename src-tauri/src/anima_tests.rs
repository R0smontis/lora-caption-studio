use super::*;
use std::io::Write;

fn fixture(root: &Path) -> TrainingRequest {
    for folder in ["configs/methods", "scripts/tasks", "输入 A", "输入 B"] {
        fs::create_dir_all(root.join(folder)).unwrap();
    }
    fs::create_dir_all(python_path(root).parent().unwrap()).unwrap();
    fs::write(python_path(root), []).unwrap();
    for file in [
        "tasks.py",
        "train.py",
        "configs/base.toml",
        "configs/presets.toml",
        "configs/methods/lora.toml",
    ] {
        fs::write(root.join(file), []).unwrap();
    }
    fs::write(
        root.join("scripts/tasks/preprocess.py"),
        "def cmd_preprocess_config(extra): pass",
    )
    .unwrap();
    let weights = root.join("权重 & model.safetensors");
    let header = br#"{"test":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}"#;
    fs::write(
        &weights,
        [&(header.len() as u64).to_le_bytes()[..], header, &[1]].concat(),
    )
    .unwrap();
    let a = root.join("输入 A/pair.bmp");
    let b = root.join("输入 B/pair.png");
    for file in [&a, &b] {
        image::RgbImage::new(64, 64).save(file).unwrap();
    }
    fs::write(a.with_extension("txt"), "\u{feff}风景").unwrap();
    fs::write(b.with_extension("txt"), "cloud").unwrap();
    TrainingRequest {
        trainer_dir: root.into(),
        output_dir: root.join("独立输出 'run'"),
        output_name: "demo_1".into(),
        image_paths: vec![a, b],
        dit: weights.clone(),
        qwen3: weights.clone(),
        vae: weights,
        preset: "low_vram".into(),
        resolution: 768,
        rank: 16,
        alpha: 64,
        learning_rate: 0.00005,
        batch_size: 2,
        accumulation: 2,
        epochs: 10,
        repeats: 3,
        save_every: 2,
    }
}

#[test]
fn dotenv_only_extracts_requested_model_paths_without_shell_expansion() {
    let env = r#"# ANIMA_DIT=not-a-model
ANIMA_DIT = "D:\模型 files\name=2.safetensors"
ANIMA_DIT=duplicate
ANIMA_VAE='relative path/model.safetensors'
UNRELATED=value"#;
    assert_eq!(
        dotenv_path(env, "ANIMA_DIT").as_deref(),
        Some(r"D:\模型 files\name=2.safetensors")
    );
    assert_eq!(
        dotenv_path(env, "ANIMA_VAE").as_deref(),
        Some("relative path/model.safetensors")
    );
    assert_eq!(dotenv_path(env, "ANIMA_TEXT_ENCODER"), None);
    let temp = tempfile::tempdir().unwrap();
    fixture(temp.path());
    fs::write(temp.path().join(".env"), env).unwrap();
    let paths = trainer_paths(temp.path()).unwrap();
    assert_eq!(paths.as_object().unwrap().len(), 4);
    assert!(!paths.to_string().contains("UNRELATED"));
}

#[test]
fn dataset_is_isolated_and_round_trips_windows_paths() {
    let temp = tempfile::tempdir().unwrap();
    let req = fixture(temp.path());
    req.validate().unwrap();
    let job = AnimaRuntime::default().reserve(&req).unwrap();
    fs::create_dir(&req.output_dir).unwrap();
    stage(&req, &req.output_dir, &job).unwrap();
    let config: toml::Table =
        toml::from_str(&fs::read_to_string(req.output_dir.join("dataset.toml")).unwrap()).unwrap();
    let dataset = &config["datasets"][0];
    assert_eq!(dataset["batch_size"].as_integer(), Some(2));
    let subset = &dataset["subsets"][0];
    assert_eq!(subset["num_repeats"].as_integer(), Some(3));
    assert_eq!(
        Path::new(subset["image_dir"].as_str().unwrap()),
        req.output_dir.join("resized")
    );
    assert_eq!(
        Path::new(subset["cache_dir"].as_str().unwrap()),
        req.output_dir.join("cache")
    );
    assert_eq!(
        fs::read_to_string(req.output_dir.join("source/000000.txt")).unwrap(),
        "风景"
    );
    assert_eq!(
        fs::read_to_string(req.output_dir.join("source/000001.txt")).unwrap(),
        "cloud"
    );
    assert!(req.output_dir.join("source/000000.png").is_file());
    assert_eq!(
        fs::read_to_string(req.image_paths[0].with_extension("txt")).unwrap(),
        "\u{feff}风景"
    );

    let [pre, train] = req.commands(&req.output_dir);
    let args = |cmd: &Command| {
        cmd.get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
    };
    let pre = args(&pre);
    let train = args(&train);
    assert_eq!(
        &pre[..4],
        ["-u", "tasks.py", "preprocess-config", "--dataset_config"]
    );
    assert_eq!(
        &train[..6],
        ["-u", "train.py", "--method", "lora", "--preset", "low_vram"]
    );
    let arg =
        |args: &[String], key: &str| args[args.iter().position(|a| a == key).unwrap() + 1].clone();
    assert_eq!(
        arg(&pre, "--dataset_config"),
        arg(&train, "--dataset_config")
    );
    assert_eq!(arg(&pre, "--target_res"), "768");
    assert_eq!(
        arg(&train, "--pretrained_model_name_or_path"),
        req.dit.to_string_lossy()
    );
    assert_eq!(arg(&train, "--gradient_accumulation_steps"), "2");
    assert_eq!(arg(&train, "--max_train_epochs"), "10");
    assert_eq!(arg(&train, "--network_dim"), "16");
    assert_eq!(arg(&train, "--learning_rate"), "0.00005");
}

#[test]
fn invalid_training_inputs_never_spawn() {
    let temp = tempfile::tempdir().unwrap();
    let mut req = fixture(temp.path());
    for name in ["", "../demo", "NUL", "a/b", "bad:thing", "COM1", "--help"] {
        req.output_name = name.into();
        assert!(req.validate().is_err());
    }
    req.output_name = "demo".into();
    req.learning_rate = f64::NAN;
    assert!(req.validate().is_err());
    req.learning_rate = 0.001;
    req.save_every = req.epochs + 1;
    assert!(req.validate().is_err());
    req.save_every = 1;
    fs::write(req.image_paths[0].with_extension("txt"), " ").unwrap();
    let job = AnimaRuntime::default().reserve(&req).unwrap();
    assert!(run(&req, &job).unwrap_err().contains("标签"));
    fs::remove_file(&req.dit).unwrap();
    assert!(req.validate().unwrap_err().contains("权重"));
    fs::remove_file(python_path(temp.path())).unwrap();
    assert!(req.validate().unwrap_err().contains(".venv"));
}

#[test]
fn stop_is_scoped_and_new_runs_wait_for_worker_exit() {
    let temp = tempfile::tempdir().unwrap();
    let req = fixture(temp.path());
    let runtime = AnimaRuntime::default();
    let first = runtime.reserve(&req).unwrap();
    let id = first.lock().id.clone();
    assert!(runtime.stop("stale").is_err());
    assert!(runtime.reserve(&req).is_err());
    runtime.stop(&id).unwrap();
    assert!(runtime.reserve(&req).is_err());
    finish(&first, Err("killed".into()));
    assert_eq!(first.lock().phase, Phase::Stopped);
    let next = runtime.reserve(&req).unwrap();
    assert!(runtime.stop(&id).is_err());
    assert_eq!(next.lock().phase, Phase::Preparing);
}

#[test]
fn progress_handles_partial_records_and_redacts_bounded_logs() {
    let temp = tempfile::tempdir().unwrap();
    let job = AnimaRuntime::default()
        .reserve(&fixture(temp.path()))
        .unwrap();
    let path = temp.path().join("progress.jsonl");
    let mut reader = ProgressReader::default();
    reader.poll(&path, &job);
    let mut stream = File::create(&path).unwrap();
    stream
        .write_all(b"{\"ev\":\"run_start\",\"total_steps\":12}\n{\"ev\":\"st")
        .unwrap();
    reader.poll(&path, &job);
    assert_eq!(job.lock().total_steps, 12);
    stream
        .write_all(b"ep\",\"global_step\":4,\"loss/current\":0.321,\"vram_gb\":6.4}\n")
        .unwrap();
    reader.poll(&path, &job);
    let mut status = job.lock();
    assert_eq!(status.step, 4);
    assert_eq!(status.vram, Some(6.4));
    assert_eq!(status.loss, Some(0.321));
    for _ in 0..150 {
        status.log("token=secretvalue");
    }
    assert_eq!(status.logs.len(), 100);
    assert!(!status.logs[0].contains("secretvalue"));
}

#[cfg(windows)]
#[test]
#[ignore = "requires ANIMA_TEST_VENV pointing to a Windows Python 3.11+ virtualenv"]
fn windows_subprocess_smoke() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let req = fixture(root);
    let venv = PathBuf::from(std::env::var_os("ANIMA_TEST_VENV").unwrap());
    fs::copy(venv.join("pyvenv.cfg"), root.join(".venv/pyvenv.cfg")).unwrap();
    fs::copy(venv.join("Scripts/pythonw.exe"), python_path(root)).unwrap();
    fs::write(
        root.join("tasks.py"),
        r#"
import sys, tomllib, pathlib
assert sys.argv[1] == 'preprocess-config'
args = dict(zip(sys.argv[2::2], sys.argv[3::2]))
assert args['--target_res'] == '768'
assert len(list(pathlib.Path(args['--src']).glob('*.txt'))) == 2
ds = tomllib.loads(pathlib.Path(args['--dataset_config']).read_text('utf8'))
assert ds['datasets'][0]['subsets'][0]['num_repeats'] == 3
print('预处理通过')
"#,
    )
    .unwrap();
    fs::write(root.join("train.py"), r#"
import sys, pathlib, json
args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
assert args['--preset'] == 'low_vram'
with open(args['--progress_jsonl'],'w') as f:
    for row in [dict(ev='run_start',total_steps=10),dict(ev='step',global_step=10,loss=.5),dict(ev='run_end',status='ok',final_step=10)]:
        print(json.dumps(row),file=f)
(pathlib.Path(args['--output_dir']) / (args['--output_name']+'.safetensors')).write_bytes(pathlib.Path(args['--vae']).read_bytes())
"#).unwrap();
    let runtime = AnimaRuntime::default();
    let job = runtime.reserve(&req).unwrap();
    let result = run(&req, &job);
    assert!(result.is_ok(), "{result:?} {:?}", job.lock().logs);
    finish(&job, result);
    assert_eq!(job.lock().loss, Some(0.5));
    assert_eq!(job.lock().step, 10);
    assert!(job.lock().checkpoint.as_ref().unwrap().is_file());
    assert_eq!(job.lock().losses, [0.5]);
    assert!(job.lock().logs.iter().any(|l| l.contains("预处理通过")));

    fs::write(root.join("tasks.py"), "raise SystemExit(7)").unwrap();
    let failed = runtime.reserve(&req).unwrap();
    let result = run(&req, &failed);
    assert!(result.as_ref().unwrap_err().contains("预处理"));
    finish(&failed, result);
    assert_eq!(failed.lock().phase, Phase::Failed);

    fs::write(root.join("tasks.py"), r#"
import sys, subprocess, time, pathlib
subprocess.Popen([sys.executable, '-c', "import pathlib,time; time.sleep(1); pathlib.Path('orphan').touch()"])
pathlib.Path('ready').touch()
time.sleep(10)
"#).unwrap();
    let stopped = runtime.reserve(&req).unwrap();
    let worker = stopped.clone();
    let handle = thread::spawn(move || finish(&worker, run(&req, &worker)));
    for _ in 0..100 {
        if root.join("ready").exists() {
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    assert!(root.join("ready").exists());
    let id = stopped.lock().id.clone();
    runtime.stop(&id).unwrap();
    handle.join().unwrap();
    assert_eq!(stopped.lock().phase, Phase::Stopped);
    thread::sleep(Duration::from_millis(1200));
    assert!(!root.join("orphan").exists());
}
