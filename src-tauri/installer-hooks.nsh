; Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
; "Open in One Terminal" shell verbs for folders, folder backgrounds, and drives.
; HKCU matches installer currentUser scope. %V = clicked path.
; NoWorkingDirectory keeps Explorer from overriding %V (System32 on Drive).

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInOneTerminal" "" "Open in One Terminal"
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInOneTerminal" "Icon" '"$INSTDIR\one-terminal.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInOneTerminal" "NoWorkingDirectory" ""
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInOneTerminal\command" "" '"$INSTDIR\one-terminal.exe" "%V"'

  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInOneTerminal" "" "Open in One Terminal"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInOneTerminal" "Icon" '"$INSTDIR\one-terminal.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInOneTerminal" "NoWorkingDirectory" ""
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInOneTerminal\command" "" '"$INSTDIR\one-terminal.exe" "%V"'

  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInOneTerminal" "" "Open in One Terminal"
  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInOneTerminal" "Icon" '"$INSTDIR\one-terminal.exe",0'
  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInOneTerminal" "NoWorkingDirectory" ""
  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInOneTerminal\command" "" '"$INSTDIR\one-terminal.exe" "%V"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\Directory\shell\OpenInOneTerminal"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\OpenInOneTerminal"
  DeleteRegKey HKCU "Software\Classes\Drive\shell\OpenInOneTerminal"
!macroend
