!ifndef BUILD_UNINSTALLER
!include "nsDialogs.nsh"
!include "FileFunc.nsh"
SetFont "Microsoft YaHei UI" 9

!define MUI_BGCOLOR "F3F4F6"
!define MUI_TEXTCOLOR "1F2329"
!define MUI_INSTALLCOLORS "2563A6 E9EBEF"
!define MUI_INSTFILESPAGE_PROGRESSBAR "colored smooth"
!define MUI_CUSTOMFUNCTION_GUIINIT ScreenShSetupInit

Var screenshPage
Var screenshTitle
Var screenshSubtitle
Var screenshPathLabel
Var screenshPath
Var screenshBrowse
Var screenshRun
Var screenshTitleFont
Var screenshBodyFont
Var screenshIcon
Var screenshPrimary
Var screenshFace
Var screenshPrimaryBorder
Var screenshCancelBorder
Var screenshBrowseBorder
Var screenshState
Var screenshFocus

LangString screenshWelcome 1033 "Install Nook"
LangString screenshWelcome 2052 "安装 Nook"
LangString screenshWelcome 1028 "安裝 Nook"
LangString screenshIntro 1033 "Screen sharing and voice, together."
LangString screenshIntro 2052 "屏幕共享与语音交流，轻松连接。"
LangString screenshIntro 1028 "螢幕分享與語音交流，輕鬆連線。"
LangString screenshVersionText 1033 "Version ${VERSION}"
LangString screenshVersionText 2052 "版本 ${VERSION}"
LangString screenshVersionText 1028 "版本 ${VERSION}"
LangString screenshLocation 1033 "Installation folder"
LangString screenshLocation 2052 "安装位置"
LangString screenshLocation 1028 "安裝位置"
LangString screenshBrowseText 1033 "Browse..."
LangString screenshBrowseText 2052 "浏览…"
LangString screenshBrowseText 1028 "瀏覽…"
LangString screenshInstall 1033 "Install"
LangString screenshInstall 2052 "开始安装"
LangString screenshInstall 1028 "開始安裝"
LangString screenshInstalling 1033 "Installing Nook"
LangString screenshInstalling 2052 "正在安装 Nook"
LangString screenshInstalling 1028 "正在安裝 Nook"
LangString screenshInstallingDetail 1033 "Please wait while Nook is installed."
LangString screenshInstallingDetail 2052 "正在写入程序文件，请稍候…"
LangString screenshInstallingDetail 1028 "正在寫入程式檔案，請稍候…"
LangString screenshComplete 1033 "You're ready to go"
LangString screenshComplete 2052 "安装完成"
LangString screenshComplete 1028 "安裝完成"
LangString screenshCompleteDetail 1033 "Nook has been installed. Click Finish to close setup."
LangString screenshCompleteDetail 2052 "Nook 已准备就绪，点击完成退出安装向导。"
LangString screenshCompleteDetail 1028 "Nook 已準備就緒，點擊完成退出安裝精靈。"
LangString screenshLaunch 1033 "Launch Nook"
LangString screenshLaunch 2052 "立即启动 Nook"
LangString screenshLaunch 1028 "立即啟動 Nook"
LangString screenshFinish 1033 "Finish"
LangString screenshFinish 2052 "完成"
LangString screenshFinish 1028 "完成"
LangString screenshCancel 1033 "Cancel"
LangString screenshCancel 2052 "取消"
LangString screenshCancel 1028 "取消"
LangString screenshInvalidPath 1033 "Choose an absolute installation folder, not a drive root."
LangString screenshInvalidPath 2052 "请选择有效的绝对安装路径，不要使用磁盘根目录。"
LangString screenshInvalidPath 1028 "請選擇有效的絕對安裝路徑，不要使用磁碟根目錄。"

!macro customWelcomePage
  Page custom ScreenShSetupWelcome ScreenShSetupPathLeave
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ScreenShSetupProgress
!macroend

!macro customFinishPage
  Page custom ScreenShSetupFinish ScreenShSetupFinishLeave
!macroend

!macro customHeader
  !insertmacro screenshSetupFunctions
!macroend

!macro screenshColor CONTROL LIGHTTEXT LIGHTBG
  ${If} ${CONTROL} != 0
  ${AndIf} ${CONTROL} != ""
    SetCtlColors ${CONTROL} ${LIGHTTEXT} ${LIGHTBG}
  ${EndIf}
!macroend

# Unlike NSD_CreateLabel, paint the solid page background with the text
# so redraws and PrintWindow don't depend on a second transparent paint.
!macro screenshLabel X Y WIDTH HEIGHT CAPTION
  nsDialogs::CreateControl STATIC ${DEFAULT_STYLES} 0 ${X} ${Y} ${WIDTH} ${HEIGHT} "${CAPTION}"
!macroend

# Resource 103 is the installerIcon (assets/branding/icon.ico).
!macro screenshHeading CAPTION
  ${NSD_CreateIcon} 12u 9u 22u 22u ""
  Pop $0
  ${NSD_SetIconFromInstaller} $0 $screenshIcon
  Call ScreenShAlignHeader
  !insertmacro screenshLabel 38u 8u 249u 24u "${CAPTION}"
  Pop $screenshTitle
  SendMessage $screenshTitle ${WM_SETFONT} $screenshTitleFont 1
!macroend

!macro screenshFocusBorder BUTTON BORDER
  ${If} $screenshFocus == ${BUTTON}
    SetCtlColors ${BORDER} 2563A6 2563A6
  ${Else}
    SetCtlColors ${BORDER} DFE2E8 DFE2E8
  ${EndIf}
  System::Call 'user32::InvalidateRect(p ${BORDER},p 0,i 1)'
!macroend

# Adjust only the horizontal bounds. $1 points to a scratch RECT.
!macro screenshHorizontalBounds PARENT CONTROL LEFT WIDTH
  System::Call 'user32::GetWindowRect(p ${CONTROL},p r1)'
  System::Call 'user32::MapWindowPoints(p 0,p ${PARENT},p r1,i 2)'
  System::Call '*$1(i,i.r3,i,i.r4)'
  IntOp $4 $4 - $3
  System::Call 'user32::SetWindowPos(p ${CONTROL},p 0,i ${LEFT},i r3,i ${WIDTH},i r4,i 0x14)'
!macroend

!macro screenshSetupFunctions
# Use the page icon (or progress bar) as the left margin and mirror it
# on the right. Keep MUI's vertical positions and scale with dialog units.
Function ScreenShAlignHeader
  System::Alloc 16
  Pop $1
  System::Call 'user32::GetWindowRect(p r0,p r1)'
  System::Call 'user32::MapWindowPoints(p 0,p $HWNDPARENT,p r1,i 2)'
  System::Call '*$1(i.r6)'
  System::Call 'user32::GetClientRect(p $HWNDPARENT,p r1)'
  System::Call '*$1(i,i,i.r7)'
  IntOp $7 $7 - $6
  GetDlgItem $0 $HWNDPARENT 1039
  System::Call 'user32::GetWindowRect(p r0,p r1)'
  System::Call 'user32::MapWindowPoints(p 0,p $HWNDPARENT,p r1,i 2)'
  System::Call '*$1(i.r2,i.r3,i.r4)'
  IntOp $7 $7 - $4
  IntOp $7 $7 + $2
  System::Call 'user32::SetWindowPos(p r0,p 0,i r7,i r3,i 0,i 0,i 0x15)'
  IntOp $7 $7 - $6
  IntOp $7 $7 - 8
  StrCpy $5 1037
  ${Do}
    GetDlgItem $0 $HWNDPARENT $5
    !insertmacro screenshHorizontalBounds $HWNDPARENT $0 $6 $7
    IntOp $5 $5 + 1
  ${LoopWhile} $5 <= 1038
  System::Free $1
FunctionEnd

# $0 is the control, $4 the inset in pixels. Windows owns the applied region.
Function ScreenShRoundControl
  System::Alloc 16
  Pop $1
  System::Call 'user32::GetClientRect(p r0, p r1)'
  System::Call '*$1(i,i,i.r2,i.r3)'
  System::Free $1
  # The region excludes its right and bottom edges.
  IntOp $2 $2 + 1
  IntOp $3 $3 + 1
  IntOp $2 $2 - $4
  IntOp $3 $3 - $4
  # CreateRoundRectRgn expects a diameter, not a radius.
  IntOp $6 10 - $4
  IntOp $6 $6 * 2
  System::Call 'gdi32::CreateRoundRectRgn(i r4,i r4,i r2,i r3,i r6,i r6)p.r1'
  System::Call 'user32::SetWindowRgn(p r0,p r1,i 1)'
FunctionEnd

# A non-notifying STATIC returns HTTRANSPARENT. The original button continues
# to handle clicks, dialog navigation, default actions and accessibility.
Function ScreenShButtonFace
  System::Call 'user32::GetParent(p r0)p.r9'
  System::Alloc 16
  Pop $1
  System::Call 'user32::GetWindowRect(p r0, p r1)'
  System::Call 'user32::MapWindowPoints(p 0, p r9, p r1, i 2)'
  System::Call '*$1(i.r2,i.r3,i.r4,i.r5)'
  System::Free $1
  IntOp $4 $4 - $2
  IntOp $5 $5 - $3
  ${NSD_GetText} $0 $6
  # WS_CHILD | WS_CLIPSIBLINGS | SS_CENTER | SS_CENTERIMAGE
  System::Call 'user32::CreateWindowExW(i 0,w "STATIC",w "",i 0x44000000,i r2,i r3,i r4,i r5,p r9,p 0,p 0,p 0)p.r8'
  SetCtlColors $8 DFE2E8 DFE2E8
  System::Call 'user32::CreateWindowExW(i 0,w "STATIC",w r6,i 0x44000201,i r2,i r3,i r4,i r5,p r9,p 0,p 0,p 0)p.r7'
  SendMessage $0 ${WM_GETFONT} 0 0 $6
  SendMessage $7 ${WM_SETFONT} $6 0
  System::Call 'user32::GetWindowLongW(p r0,i -16)i.r6'
  IntOp $6 $6 | 0x04000000 # WS_CLIPSIBLINGS
  System::Call 'user32::SetWindowLongW(p r0,i -16,i r6)'
  StrCpy $4 0
  Call ScreenShRoundControl
  StrCpy $0 $8
  Call ScreenShRoundControl
  System::Call 'user32::SetWindowPos(p r8,p 0,i 0,i 0,i 0,i 0,i 0x53)'
  StrCpy $0 $7
  StrCpy $4 1
  Call ScreenShRoundControl
  SetCtlColors $7 1F2329 FFFFFF
  # Place the caption above its button without taking focus.
  System::Call 'user32::SetWindowPos(p r7,p 0,i 0,i 0,i 0,i 0,i 0x53)'
FunctionEnd

Function ScreenShButtonState
  System::Store S
  SendMessage $screenshPrimary 0xF2 0 0 $0 # BM_GETSTATE
  IntOp $0 $0 & 0x204 # BST_HOT | BST_PUSHED
  # Some Windows themes don't report BST_HOT.
  System::Call 'user32::GetCursorPos(*l .r1)i.r2'
  ${If} $2 != 0
    System::Call 'user32::WindowFromPoint(l r1)p.r2'
    ${If} $2 == $screenshPrimary
    ${OrIf} $2 == $screenshFace
      StrCpy $0 1
    ${EndIf}
  ${EndIf}
  ${If} $0 != $screenshState
    StrCpy $screenshState $0
    ${If} $0 == 0
      SetCtlColors $screenshFace FFFFFF 2563A6
    ${Else}
      SetCtlColors $screenshFace FFFFFF 1D5792
    ${EndIf}
    System::Call 'user32::InvalidateRect(p $screenshFace,p 0,i 1)'
  ${EndIf}
  System::Call 'user32::GetFocus()p.r5'
  ${If} $5 != $screenshFocus
    StrCpy $screenshFocus $5
    StrCpy $0 $screenshFace
    StrCpy $4 0
    ${If} $5 == $screenshPrimary
      StrCpy $4 2
    ${EndIf}
    Call ScreenShRoundControl
    GetDlgItem $0 $HWNDPARENT 2
    !insertmacro screenshFocusBorder $0 $screenshCancelBorder
    ${If} $screenshBrowse != 0
      !insertmacro screenshFocusBorder $screenshBrowse $screenshBrowseBorder
    ${EndIf}
  ${EndIf}
  System::Store L
FunctionEnd

# The wizard owns Cancel across all three pages. MUI resets its text on
# each transition, but its rounded border and caption only need creating once.
Function ScreenShSetupCancel
  GetDlgItem $0 $HWNDPARENT 2
  ${NSD_SetText} $0 "$(screenshCancel)"
  ${If} $screenshCancelBorder == ""
    Call ScreenShButtonFace
    StrCpy $screenshCancelBorder $8
  ${Else}
    SetCtlColors $screenshCancelBorder DFE2E8 DFE2E8
    System::Call 'user32::InvalidateRect(p $screenshCancelBorder,p 0,i 1)'
  ${EndIf}
FunctionEnd

Function ScreenShShowPage
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 ${SW_SHOW}
  StrCpy $screenshPrimary $0
  Call ScreenShButtonFace
  StrCpy $screenshFace $7
  StrCpy $screenshPrimaryBorder $8
  SetCtlColors $8 93B9E0 93B9E0
  Call ScreenShSetupCancel
  ${If} $screenshBrowse != 0
    StrCpy $0 $screenshBrowse
    Call ScreenShButtonFace
    StrCpy $screenshBrowseBorder $8
  ${EndIf}
  StrCpy $screenshState -1
  StrCpy $screenshFocus -1
  Call ScreenShButtonState
  ${NSD_CreateTimer} ScreenShButtonState 50
  nsDialogs::Show
  ${NSD_KillTimer} ScreenShButtonState
  System::Call 'user32::DestroyWindow(p $screenshFace)'
  System::Call 'user32::DestroyWindow(p $screenshPrimaryBorder)'
  ${NSD_FreeIcon} $screenshIcon
FunctionEnd

Function ScreenShSetupInit
  CreateFont $screenshTitleFont "Microsoft YaHei UI" 18 600
  CreateFont $screenshBodyFont "Microsoft YaHei UI" 10 400
  Call ScreenShSetupColors
FunctionEnd

Function ScreenShSetupColors
  GetDlgItem $0 $HWNDPARENT 1036
  ShowWindow $0 ${SW_HIDE}
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, *i 0, i 4)'
  # Set the Windows 11 frame after choosing light mode. DWM uses COLORREF.
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT,i 34,*i -2,i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT,i 35,*i 0xF6F4F3,i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT,i 36,*i 0x29231F,i 4)'
  !insertmacro screenshColor $HWNDPARENT 1F2329 F3F4F6
  !insertmacro screenshColor $screenshPage 1F2329 F3F4F6
  !insertmacro screenshColor $screenshTitle 1F2329 F3F4F6
  !insertmacro screenshColor $screenshSubtitle 646A73 F3F4F6
  !insertmacro screenshColor $screenshPathLabel 646A73 F3F4F6
  !insertmacro screenshColor $screenshPath 1F2329 FFFFFF
  !insertmacro screenshColor $screenshBrowse 1F2329 FFFFFF
  !insertmacro screenshColor $screenshRun 1F2329 F3F4F6
  GetDlgItem $0 $HWNDPARENT 1028
  !insertmacro screenshColor $0 646A73 F3F4F6
  GetDlgItem $0 $HWNDPARENT 1256
  !insertmacro screenshColor $0 646A73 F3F4F6
  GetDlgItem $0 $HWNDPARENT 1034
  !insertmacro screenshColor $0 1F2329 F3F4F6
  GetDlgItem $0 $HWNDPARENT 1037
  !insertmacro screenshColor $0 1F2329 F3F4F6
  GetDlgItem $0 $HWNDPARENT 1038
  !insertmacro screenshColor $0 646A73 F3F4F6
  GetDlgItem $0 $HWNDPARENT 2
  !insertmacro screenshColor $0 1F2329 FFFFFF
  System::Call 'user32::InvalidateRect(p $HWNDPARENT, p 0, i 1)'
FunctionEnd

Function ScreenShSetupResetControls
  StrCpy $screenshPage 0
  StrCpy $screenshTitle 0
  StrCpy $screenshSubtitle 0
  StrCpy $screenshPathLabel 0
  StrCpy $screenshPath 0
  StrCpy $screenshBrowse 0
  StrCpy $screenshRun 0
FunctionEnd

Function ScreenShSetupWelcome
  Call ScreenShSetupResetControls
  !insertmacro MUI_HEADER_TEXT "Nook" "$(screenshVersionText)"
  nsDialogs::Create 1018
  Pop $screenshPage
  ${If} $screenshPage == error
    Abort
  ${EndIf}
  !insertmacro screenshHeading "$(screenshWelcome)"
  !insertmacro screenshLabel 12u 36u 275u 18u "$(screenshIntro)"
  Pop $screenshSubtitle
  SendMessage $screenshSubtitle ${WM_SETFONT} $screenshBodyFont 1
  !insertmacro screenshLabel 12u 61u 270u 12u "$(screenshLocation)"
  Pop $screenshPathLabel
  # Put the border and padding behind a native, borderless directory edit.
  nsDialogs::CreateControl STATIC ${DEFAULT_STYLES} 0 12u 76u 214u 17u ""
  Pop $0
  SetCtlColors $0 DFE2E8 DFE2E8
  StrCpy $4 0
  Call ScreenShRoundControl
  nsDialogs::CreateControl STATIC ${DEFAULT_STYLES} 0 12u 76u 214u 17u ""
  Pop $0
  SetCtlColors $0 FFFFFF FFFFFF
  StrCpy $4 1
  Call ScreenShRoundControl
  System::Call 'user32::SetWindowPos(p r0,p 0,i 0,i 0,i 0,i 0,i 0x13)'
  ${NSD_CreateDirRequest} 18u 80u 202u 11u "$INSTDIR"
  Pop $screenshPath
  System::Call 'user32::SetWindowLongW(p $screenshPath,i -20,i 0)'
  System::Call 'user32::SetWindowPos(p $screenshPath,p 0,i 0,i 0,i 0,i 0,i 0x33)'
  SendMessage $screenshPath ${WM_SETFONT} $screenshBodyFont 1
  ${NSD_CreateBrowseButton} 232u 76u 55u 17u "$(screenshBrowseText)"
  Pop $screenshBrowse
  ${NSD_OnClick} $screenshBrowse ScreenShSetupBrowse
  GetDlgItem $0 $HWNDPARENT 1
  ${NSD_SetText} $0 "$(screenshInstall)"
  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_HIDE}
  Call ScreenShSetupColors
  SendMessage $HWNDPARENT 0x28 $screenshPath 1
  Call ScreenShShowPage
FunctionEnd

Function ScreenShSetupBrowse
  Pop $0
  nsDialogs::SelectFolderDialog "$(screenshLocation)" "$INSTDIR"
  Pop $0
  ${If} $0 != error
    ${GetFileName} $0 $1
    ${If} $1 != "${PRODUCT_FILENAME}"
      StrCpy $0 "$0\${PRODUCT_FILENAME}"
    ${EndIf}
    ${NSD_SetText} $screenshPath $0
  ${EndIf}
FunctionEnd

Function ScreenShSetupPathLeave
  ${NSD_GetText} $screenshPath $0
  System::Call 'shlwapi::PathIsRelativeW(w r0)i.r1'
  ${If} $0 == ""
  ${OrIf} $1 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(screenshInvalidPath)"
    Abort
  ${EndIf}
  # NSIS GetFullPathName requires the target to exist. A fresh installation
  # must also accept a folder that has not been created yet.
  System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r2, p 0)i.r1'
  ${If} $1 == 0
  ${OrIf} $1 >= ${NSIS_MAX_STRLEN}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(screenshInvalidPath)"
    Abort
  ${EndIf}
  System::Call 'shlwapi::PathIsRootW(w r2)i.r1'
  ${If} $1 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(screenshInvalidPath)"
    Abort
  ${EndIf}
  StrCpy $INSTDIR $2
FunctionEnd

Function ScreenShSetupProgress
  Call ScreenShSetupResetControls
  SetAutoClose true
  !insertmacro MUI_HEADER_TEXT "$(screenshInstalling)" "$(screenshInstallingDetail)"
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_HIDE}
  ShowWindow $mui.InstFilesPage.ShowLogButton ${SW_HIDE}
  Call ScreenShSetupCancel
  # Match the custom pages' 12u padding without hard-coding the DPI.
  System::Call '*(i 12,i 0,i 0,i 0)p.r1'
  System::Call 'user32::MapDialogRect(p $mui.InstFilesPage,p r1)'
  System::Call '*$1(i.r6)'
  System::Call 'user32::GetClientRect(p $mui.InstFilesPage,p r1)'
  System::Call '*$1(i,i,i.r7)'
  IntOp $7 $7 - $6
  IntOp $7 $7 - $6
  !insertmacro screenshHorizontalBounds $mui.InstFilesPage $mui.InstFilesPage.Text $6 $7
  !insertmacro screenshHorizontalBounds $mui.InstFilesPage $mui.InstFilesPage.ProgressBar $6 $7
  System::Free $1
  StrCpy $0 $mui.InstFilesPage.ProgressBar
  Call ScreenShAlignHeader
  Call ScreenShSetupColors
  !insertmacro screenshColor $mui.InstFilesPage 1F2329 F3F4F6
  !insertmacro screenshColor $mui.InstFilesPage.Text 646A73 F3F4F6
  !insertmacro screenshColor $mui.InstFilesPage.Log 1F2329 FFFFFF
  System::Call 'uxtheme::SetWindowTheme(p $mui.InstFilesPage.ProgressBar, w "", w "")'
  # Both progress messages take COLORREF (0x00BBGGRR).
  SendMessage $mui.InstFilesPage.ProgressBar 0x409 0 0xA66325
  SendMessage $mui.InstFilesPage.ProgressBar 0x2001 0 0xEFEBE9
FunctionEnd

Function ScreenShSetupFinish
  Call ScreenShSetupResetControls
  !insertmacro MUI_HEADER_TEXT "Nook" "$(screenshVersionText)"
  nsDialogs::Create 1018
  Pop $screenshPage
  !insertmacro screenshHeading "$(screenshComplete)"
  !insertmacro screenshLabel 12u 51u 270u 30u "$(screenshCompleteDetail)"
  Pop $screenshSubtitle
  SendMessage $screenshSubtitle ${WM_SETFONT} $screenshBodyFont 1
  ${NSD_CreateCheckbox} 12u 98u 270u 20u "$(screenshLaunch)"
  Pop $screenshRun
  ${NSD_Check} $screenshRun
  GetDlgItem $0 $HWNDPARENT 1
  ${NSD_SetText} $0 "$(screenshFinish)"
  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_HIDE}
  Call ScreenShSetupColors
  Call ScreenShShowPage
FunctionEnd

Function ScreenShSetupFinishLeave
  !ifndef SCREENSH_UI_PREVIEW_THEME
    ${NSD_GetState} $screenshRun $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $1 ""
      ${If} ${isUpdated}
        StrCpy $1 "--updated"
      ${EndIf}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    ${EndIf}
  !endif
FunctionEnd
!macroend
!endif
