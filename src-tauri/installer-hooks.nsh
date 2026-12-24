; Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
; "Open in Fork ADE" shell verbs for folders, folder backgrounds, and drives.
; HKCU matches installer currentUser scope. %V = clicked path.
; NoWorkingDirectory keeps Explorer from overriding %V (System32 on Drive).

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInForkADE" "" "Open in Fork ADE"
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInForkADE" "Icon" '"$INSTDIR\fork-ade.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInForkADE" "NoWorkingDirectory" ""
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInForkADE\command" "" '"$INSTDIR\fork-ade.exe" "%V"'

  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInForkADE" "" "Open in Fork ADE"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInForkADE" "Icon" '"$INSTDIR\fork-ade.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInForkADE" "NoWorkingDirectory" ""
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInForkADE\command" "" '"$INSTDIR\fork-ade.exe" "%V"'

  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInForkADE" "" "Open in Fork ADE"
  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInForkADE" "Icon" '"$INSTDIR\fork-ade.exe",0'
  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInForkADE" "NoWorkingDirectory" ""
  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInForkADE\command" "" '"$INSTDIR\fork-ade.exe" "%V"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\Directory\shell\OpenInForkADE"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\OpenInForkADE"
  DeleteRegKey HKCU "Software\Classes\Drive\shell\OpenInForkADE"
!macroend
