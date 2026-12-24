; Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
; "Open in RunJunction" shell verbs for folders, folder backgrounds, and drives.
; HKCU matches installer currentUser scope. %V = clicked path.
; NoWorkingDirectory keeps Explorer from overriding %V (System32 on Drive).

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInRunJunction" "" "Open in RunJunction"
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInRunJunction" "Icon" '"$INSTDIR\runjunction.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInRunJunction" "NoWorkingDirectory" ""
  WriteRegStr HKCU "Software\Classes\Directory\shell\OpenInRunJunction\command" "" '"$INSTDIR\runjunction.exe" "%V"'

  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInRunJunction" "" "Open in RunJunction"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInRunJunction" "Icon" '"$INSTDIR\runjunction.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInRunJunction" "NoWorkingDirectory" ""
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\OpenInRunJunction\command" "" '"$INSTDIR\runjunction.exe" "%V"'

  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInRunJunction" "" "Open in RunJunction"
  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInRunJunction" "Icon" '"$INSTDIR\runjunction.exe",0'
  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInRunJunction" "NoWorkingDirectory" ""
  WriteRegStr HKCU "Software\Classes\Drive\shell\OpenInRunJunction\command" "" '"$INSTDIR\runjunction.exe" "%V"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\Directory\shell\OpenInRunJunction"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\OpenInRunJunction"
  DeleteRegKey HKCU "Software\Classes\Drive\shell\OpenInRunJunction"
!macroend
