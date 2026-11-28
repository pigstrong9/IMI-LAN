fn main() {
    // 无边框窗口的 IMIWin 桥命令:必须在 app manifest 里声明,
    // 才会生成 allow-<command> 权限供 capabilities 引用(否则 invoke 报 not allowed)。
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "win_minimize",
                "win_toggle_maximize",
                "win_close",
                "win_is_maximized",
                "win_drag",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
