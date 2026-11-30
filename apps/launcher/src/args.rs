//! Command-line parsing for `flai-launcher`.

use std::fmt;
use std::path::PathBuf;

pub const USAGE: &str = "\
flai-launcher — запуск FL Studio с CDP-каналом для FLAI

Использование:
  flai-launcher [--fl-path PATH] [--no-agent] [--port N] [--focus]
  flai-launcher status
  flai-launcher --help

Параметры:
  --fl-path PATH  каталог установки или полный путь к FL64.exe
                  (по умолчанию C:\\Program Files\\Image-Line\\FL Studio 2026)
  --no-agent      не запускать локальный агент (только FL и панель)
  --no-patch      не запускать flai-patcher runtime после старта FL
  --patch         запустить flai-patcher runtime (по умолчанию включено)
  --port N        занять конкретный порт 127.0.0.1 вместо свободного
  --focus         открыть панель Gopher в уже запущенном экземпляре и выйти
  --help, -h      эта справка

Коды выхода:
  0 успех; 2 ошибка аргументов; 3 FL не найден или неверная версия;
  4 FL Studio уже запущен; 5 не удалось запустить FL или агент;
  6 не удалось открыть панель
";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cmd {
    Run(Options),
    Status,
    Help,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Options {
    pub fl_path: Option<PathBuf>,
    pub no_agent: bool,
    pub patch: bool,
    pub port: Option<u16>,
    pub focus: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self { fl_path: None, no_agent: false, patch: true, port: None, focus: false }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArgError {
    Unknown(String),
    MissingValue(&'static str),
    BadPort(String),
}

impl fmt::Display for ArgError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ArgError::Unknown(a) => write!(f, "неизвестный аргумент: {a}"),
            ArgError::MissingValue(a) => write!(f, "у {a} нет значения"),
            ArgError::BadPort(p) => write!(f, "некорректный порт: {p} (ожидается 1..=65535)"),
        }
    }
}

pub fn parse<I>(args: I) -> Result<Cmd, ArgError>
where
    I: IntoIterator<Item = String>,
{
    let mut it = args.into_iter();
    let mut first = true;
    let mut opts = Options::default();
    let mut status = false;
    let mut patch_explicit = false;

    while let Some(arg) = it.next() {
        if first && arg == "status" {
            status = true;
            first = false;
            continue;
        }
        first = false;
        match arg.as_str() {
            "--help" | "-h" => return Ok(Cmd::Help),
            "--no-agent" => opts.no_agent = true,
            "--no-patch" => {
                opts.patch = false;
                patch_explicit = true;
            }
            "--patch" => {
                opts.patch = true;
                patch_explicit = true;
            }
            "--focus" => opts.focus = true,
            "--fl-path" => {
                let v = it.next().ok_or(ArgError::MissingValue("--fl-path"))?;
                if v.is_empty() {
                    return Err(ArgError::MissingValue("--fl-path"));
                }
                opts.fl_path = Some(PathBuf::from(v));
            }
            "--port" => {
                let v = it.next().ok_or(ArgError::MissingValue("--port"))?;
                let port: u16 = v.parse().map_err(|_| ArgError::BadPort(v.clone()))?;
                if port == 0 {
                    return Err(ArgError::BadPort(v));
                }
                opts.port = Some(port);
            }
            other => return Err(ArgError::Unknown(other.to_string())),
        }
    }

    if status {
        if opts.fl_path.is_some() || opts.no_agent || opts.port.is_some() || opts.focus || patch_explicit {
            return Err(ArgError::Unknown("status не принимает других параметров".into()));
        }
        return Ok(Cmd::Status);
    }
    Ok(Cmd::Run(opts))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(a: &[&str]) -> Result<Cmd, ArgError> {
        parse(a.iter().map(|s| s.to_string()))
    }

    #[test]
    fn defaults() {
        assert_eq!(
            p(&[]).unwrap(),
            Cmd::Run(Options { patch: true, ..Options::default() })
        );
    }

    #[test]
    fn patch_toggles() {
        match p(&["--no-patch"]).unwrap() {
            Cmd::Run(o) => assert!(!o.patch),
            other => panic!("{other:?}"),
        }
        match p(&["--no-patch", "--patch"]).unwrap() {
            Cmd::Run(o) => assert!(o.patch),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn all_run_flags() {
        let got = p(&["--fl-path", "D:\\FL", "--no-agent", "--port", "9231", "--focus"]).unwrap();
        assert_eq!(
            got,
            Cmd::Run(Options {
                fl_path: Some(PathBuf::from("D:\\FL")),
                no_agent: true,
                patch: true,
                port: Some(9231),
                focus: true,
            })
        );
    }

    #[test]
    fn status_only_first() {
        assert_eq!(p(&["status"]).unwrap(), Cmd::Status);
        assert!(p(&["status", "--no-agent"]).is_err());
    }

    #[test]
    fn focus_is_a_run_option_not_a_subcommand() {
        assert_eq!(
            p(&["--focus"]).unwrap(),
            Cmd::Run(Options { patch: true, focus: true, ..Options::default() })
        );
    }

    #[test]
    fn errors() {
        assert_eq!(p(&["--port"]).unwrap_err(), ArgError::MissingValue("--port"));
        assert_eq!(p(&["--port", "0"]).unwrap_err(), ArgError::BadPort("0".into()));
        assert_eq!(p(&["--port", "70000"]).unwrap_err(), ArgError::BadPort("70000".into()));
        assert_eq!(p(&["--port", "x"]).unwrap_err(), ArgError::BadPort("x".into()));
        assert_eq!(p(&["--wat"]).unwrap_err(), ArgError::Unknown("--wat".into()));
        assert!(p(&["--fl-path"]).is_err());
    }
}
