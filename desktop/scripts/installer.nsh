!macro preInit
  ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${if} $R0 == ""
    ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallDir"
  ${endif}
  ${if} $R0 == ""
    StrCpy $R0 "$LOCALAPPDATA\Programs\IMI-LAN"
  ${endif}
  IfFileExists "$R0\go2rtc.yaml" 0 +3
    CreateDirectory "$TEMP\IMI-LAN-config-backup"
    CopyFiles /SILENT "$R0\go2rtc.yaml" "$TEMP\IMI-LAN-config-backup\go2rtc.yaml"
!macroend

!macro customInstall
  ${if} ${FileExists} "$TEMP\IMI-LAN-config-backup\go2rtc.yaml"
    CopyFiles /SILENT "$TEMP\IMI-LAN-config-backup\go2rtc.yaml" "$INSTDIR\go2rtc.yaml"
  ${endif}
  ; 备份里是登录令牌，恢复完必须从临时目录抹掉
  RMDir /r "$TEMP\IMI-LAN-config-backup"
!macroend
