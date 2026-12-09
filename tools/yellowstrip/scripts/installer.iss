; 黄条 · Inno Setup 安装包脚本
;
; 为什么要它：electron-builder 的 NSIS 安装包在本机跑完退出码 0 但什么都没装（
; 反病毒 / 多用户宏 / 解压阶段都可能，至今没定位），换成 Inno Setup 打一个确定能装的。
;
; 用法（不要直接双击 ISCC，版本号从 package.json 注入）：
;   node scripts/make-installer.mjs
;
; 关键点：
;   - 按用户安装到 %LOCALAPPDATA%\Programs\黄条，不需要管理员权限
;   - 卸载只删安装目录，%APPDATA%\黄条（用户数据）一律不动
;   - 装之前如果黄条正在运行，先提示退出（否则文件被占用会装失败）

#define AppName "黄条"
#define AppExeName "黄条.exe"
#define AppPublisher "黄条"

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SrcDir
  #define SrcDir "..\release\win-unpacked"
#endif
#ifndef OutputDir
  #define OutputDir "..\release"
#endif
; 正式包用 lzma2/max；只想校验脚本能不能编译时可以 /DSetupCompression=none 快速跑一遍
#ifndef SetupCompression
  #define SetupCompression "lzma2/max"
#endif

[Setup]
AppId={{8F2B6A31-4C4E-4A0E-9C1D-6C2B0E5A7D31}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Programs\黄条
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
DisableWelcomePage=no
PrivilegesRequired=lowest
OutputDir={#OutputDir}
OutputBaseFilename={#AppName}-{#AppVersion}-安装包
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppName}
Compression={#SetupCompression}
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; 不要用 Restart Manager 去"帮忙关闭"黄条：它是托盘常驻程序，被强杀会丢未落盘的数据，
; 改成自己提示用户先退出
CloseApplications=no
RestartApplications=no
AllowNoIcons=yes
ShowLanguageDialog=no
MinVersion=10.0

[Languages]
Name: "chs"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
CreateDesktopIcon=创建桌面快捷方式(&D)
AdditionalIcons=附加快捷方式：
LaunchProgram=运行 %1
UninstallProgram=卸载 %1

[Messages]
; 只覆盖引导流程里用户看得见的文案（其余留英文兜底，不影响安装）
SetupAppTitle=安装
SetupWindowTitle=安装 - %1
UninstallAppTitle=卸载
UninstallAppFullTitle=%1 卸载
ButtonBack=< 上一步(&B)
ButtonNext=下一步(&N) >
ButtonInstall=安装(&I)
ButtonCancel=取消
ButtonFinish=完成(&F)
ButtonBrowse=浏览(&B)...
ButtonOK=确定
WelcomeLabel1=欢迎使用 [name] 安装向导
WelcomeLabel2=即将在你的电脑上安装 [name/ver]。%n%n建议先关掉正在运行的「黄条」再继续。
WizardSelectDir=选择安装位置
SelectDirLabel3=「黄条」会安装到下面的文件夹。想换位置点「浏览」。
SelectDirBrowseLabel=点「下一步」继续；想装到别的地方点「浏览」。
DiskSpaceMBLabel=至少需要 [mb] MB 可用空间。
WizardSelectTasks=选择附加任务
SelectTasksLabel2=选择安装「黄条」时要顺便做的事，然后点「下一步」。
WizardReady=准备安装
ReadyLabel1=安装程序已经准备好，点「安装」开始。
ReadyLabel2a=点「安装」继续；想改设置点「上一步」。
ReadyMemoDir=安装位置：
ReadyMemoTasks=附加任务：
WizardInstalling=正在安装
InstallingLabel=正在把「黄条」装到你的电脑，请稍候。
FinishedHeadingLabel=「黄条」安装完成
FinishedLabel=「黄条」已经装好了，用桌面或开始菜单里的快捷方式就能打开。
ClickFinish=点「完成」退出安装程序。
StatusExtractFiles=正在解压文件...
StatusCreateIcons=正在创建快捷方式...
StatusCreateRegistryEntries=正在写注册表...
StatusSavingUninstall=正在保存卸载信息...
StatusRunProgram=正在收尾...
UninstallAppRunningError=卸载程序检测到 %1 正在运行。%n%n请先从托盘右键「退出」关掉它，再点「确定」继续，或点「取消」退出。
ConfirmUninstall=确定要卸载 %1 吗？%n%n（你的数据在 %APPDATA%\黄条，不会被删。）
UninstalledAll=%1 已卸载。
UninstallStatusLabel=正在卸载 %1，请稍候...

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: checkedonce

[Files]
Source: "{#SrcDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon; Comment: "透明桌面插件"

[Run]
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent
; 自动更新（应用传 /update 静默安装）：装完直接把黄条重新打开
Filename: "{app}\{#AppExeName}"; Flags: nowait; Check: ShouldRelaunch

[UninstallDelete]
; 只清安装目录；用户数据在 %APPDATA%\黄条，任何情况下都不动
Type: filesandordirs; Name: "{app}"

[Code]
{ 命令行里有没有某个参数 }
function HasParam(const S: String): Boolean;
var
  i: Integer;
begin
  Result := False;
  for i := 1 to ParamCount do
  begin
    if CompareText(ParamStr(i), S) = 0 then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

{ 是不是自动更新触发的静默安装 }
function ShouldRelaunch(): Boolean;
begin
  Result := HasParam('/update');
end;

{ 黄条是否正在运行：tasklist 里有没有 黄条.exe }
function YellowStripRunning(): Boolean;
var
  ResultCode: Integer;
begin
  ResultCode := 1;
  Exec(ExpandConstant('{cmd}'),
       '/c tasklist /FI "IMAGENAME eq 黄条.exe" | find /I "黄条.exe"',
       '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := (ResultCode = 0);
end;

{ 等黄条退出，最多 Secs 秒 }
function WaitYellowStripExit(Secs: Integer): Boolean;
var
  i: Integer;
begin
  Result := False;
  for i := 1 to Secs * 2 do
  begin
    if not YellowStripRunning() then
    begin
      Result := True;
      Exit;
    end;
    Sleep(500);
  end;
end;

function InitializeSetup(): Boolean;
begin
  Result := True;
  if not YellowStripRunning() then
    Exit;

  { 自动更新：应用刚收到 /update 就退出，这里等它把文件锁放掉，别弹框 }
  if HasParam('/update') or WizardSilent then
  begin
    if not WaitYellowStripExit(30) then
    begin
      if not WizardSilent then
        MsgBox('黄条还在运行，更新没能开始。' + #13#10 + #13#10 +
               '请从托盘图标右键选择「退出」，再运行一次安装包。', mbError, MB_OK);
      Result := False;
    end;
    Exit;
  end;

  { 交互式安装：先提示，用户确认后照样等它退出 }
  if MsgBox('检测到「黄条」正在运行。' + #13#10 + #13#10 +
            '安装会先等它退出（请顺手从托盘右键「退出」，或控制台左下角「退出黄条」）。' + #13#10 + #13#10 +
            '继续安装吗？',
            mbConfirmation, MB_YESNO) = IDNO then
  begin
    Result := False;
    Exit;
  end;
  if not WaitYellowStripExit(30) then
  begin
    MsgBox('黄条还在运行，安装没能开始。请退出黄条后再运行安装包。', mbError, MB_OK);
    Result := False;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
  begin
    MsgBox('已卸载「黄条」。' + #13#10 + #13#10 +
           '你的数据（待办 / 便签 / 日程 / 飞书登录）还在：' + #13#10 +
           ExpandConstant('{userappdata}') + '\黄条' + #13#10 + #13#10 +
           '需要彻底清干净的话，手动删掉这个文件夹即可。',
           mbInformation, MB_OK);
  end;
end;
