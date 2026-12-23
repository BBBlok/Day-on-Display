; Параметры передаёт build-setup.ps1 после проверки описи.
#define ProductID "DayOnDisplay-429DC13D-2A62-4ABF-A87C-094313F53C68"
[Setup]
AppId={#ProductID}
AppName=Day on Display
AppVersion={#Version}
VersionInfoVersion={#Words}
VersionInfoProductVersion={#Words}
VersionInfoTextVersion={#Version}
VersionInfoProductTextVersion={#Version}
UninstallDisplayName=Day on Display
UninstallDisplayIcon={app}\DayOnDisplay.exe
UninstallDisplaySize={#Bytes}
DefaultDirName={code:DefaultPath}
SetupArchitecture=x86
ArchitecturesAllowed={#Allowed}
MinVersion=10.0
PrivilegesRequired=lowest
Uninstallable=no
CreateUninstallRegKey=no
UsePreviousAppDir=no
UsePreviousTasks=no
UsePreviousGroup=no
UsePreviousLanguage=no
DisableDirPage=no
DisableProgramGroupPage=yes
AppendDefaultDirName=no
DirExistsWarning=no
CloseApplications=no
RestartApplications=no
AllowCancelDuringInstall=yes
DisableWelcomePage=no
ShowLanguageDialog=no
SetupMutex={#ProductID}-Setup
LanguageDetectionMethod=uilanguage
WizardStyle=modern dynamic
WizardImageFile=welcome.png
WizardSmallImageFile=..\controls\icon.png
WizardSizePercent=115,120
Compression=lzma2/fast
SolidCompression=yes
OutputDir={#Input}
OutputBaseFilename=Day-on-Display-Setup-{#Target}

[Languages]
Name: en; MessagesFile: "compiler:Default.isl"
Name: ru; MessagesFile: "compiler:Languages\Russian.isl"
Name: es; MessagesFile: "compiler:Languages\Spanish.isl"

#include "messages.iss"

[Tasks]
Name: desktop; Description: "{cm:Desktop}"; Check: Fresh; Flags: unchecked
Name: startup; Description: "{cm:Startup}"; Check: Fresh
Name: updates; Description: "{cm:Updates}"; Check: Fresh

[Files]
Source: "{#Input}\payload\Autostart-DayOnDisplay.ps1"; DestDir: "{tmp}"; Flags: dontcopy
Source: "tour\tour-*.png"; DestDir: "{tmp}"; Flags: dontcopy
Source: "{#Input}\DayOnDisplay.exe"; DestName: "guard.exe"; Flags: dontcopy
Source: "{#Input}\DayOnDisplay.exe"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: CopiedFile
Source: "{#Input}\Uninstall.exe"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: CopiedFile
Source: "{#Input}\payload\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs uninsneveruninstall; AfterInstall: CopiedFile
Source: "{#Input}\payload.json"; DestDir: "{app}"; Flags: ignoreversion; BeforeInstall: Barrier; AfterInstall: FinishFiles

[Registry]
Root: HKCU32; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1"; ValueType: string; ValueName: "DisplayName"; ValueData: "Day on Display"; Check: NewInstall
Root: HKCU32; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1"; ValueType: string; ValueName: "DisplayVersion"; ValueData: "{#Version}"; Check: NewInstall
Root: HKCU32; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1"; ValueType: string; ValueName: "DisplayIcon"; ValueData: "{app}\DayOnDisplay.exe"; Check: NewInstall
Root: HKCU32; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1"; ValueType: string; ValueName: "InstallLocation"; ValueData: "{app}"; Check: NewInstall
Root: HKCU32; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1"; ValueType: string; ValueName: "UninstallString"; ValueData: """{app}\Uninstall.exe"""; Check: NewInstall
Root: HKCU32; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1"; ValueType: string; ValueName: "QuietUninstallString"; ValueData: """{app}\Uninstall.exe"" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART"; Check: NewInstall
Root: HKCU32; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1"; ValueType: dword; ValueName: "EstimatedSize"; ValueData: "{#KB}"; Check: NewInstall
Root: HKCU32; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1"; ValueType: dword; ValueName: "NoModify"; ValueData: "1"; Check: NewInstall
Root: HKCU32; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1"; ValueType: dword; ValueName: "NoRepair"; ValueData: "1"; Check: NewInstall

[Icons]
Name: "{userprograms}\Day on Display"; Filename: "{app}\DayOnDisplay.exe"; WorkingDir: "{app}"; Check: NewInstall
Name: "{userdesktop}\Day on Display"; Filename: "{app}\DayOnDisplay.exe"; WorkingDir: "{app}"; Tasks: desktop; Check: DesktopLink

[Run]
Filename: "{app}\DayOnDisplay.exe"; WorkingDir: "{app}"; Description: "{cm:Launch}"; Flags: postinstall nowait skipifsilent; Check: NewInstall
Filename: "{sys}\notepad.exe"; Parameters: """{app}\app\README.md"""; Description: "{cm:Guide}"; Flags: postinstall nowait skipifsilent unchecked; Check: NewInstall

[Code]
const
  Key = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductID}_is1';
var
  Lock, CopiedFiles: Integer;
  Registered, Guard, AcceptedTask: String;
  Ready, Failed, Repair, InCopy, CreatedLock: Boolean;

function OpenLock(Path: String; Access, Share, Security, Mode, Flags, Template: Integer): Integer;
  external 'CreateFileW@kernel32.dll stdcall';
function CloseHandle(H: Integer): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';
function ProcessId: Integer;
  external 'GetCurrentProcessId@kernel32.dll stdcall';

function Root: String;
begin Result := RemoveBackslashUnlessRoot(ExpandConstant('{app}')); end;

function Quote(S: String): String;
begin Result := '"' + S + '"'; end;

function Flag(Value: Boolean): String;
begin if Value then Result := '1' else Result := '0'; end;

function Entry: String;
begin Result := Root + '\DayOnDisplay.exe'; end;

function RunTool(Path, Args: String): Boolean;
var Code: Integer;
begin
  Result := Exec(Path, Args, '', SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
  Log('Day on Display: ' + ExtractFileName(Path) + ', code=' + IntToStr(Code));
end;

function Acquire: String;
begin
  Lock := OpenLock(Root + '\install.lock', $C0000000, 0, 0, 4, $00200000, 0);
  if Lock <> -1 then Result := ''
  else begin
    { ERROR_SHARING_VIOLATION и ERROR_LOCK_VIOLATION. }
    case DLLGetLastError of
      32, 33: Result := CustomMessage('Busy');
    else
      Result := CustomMessage('Access');
    end;
  end;
end;

procedure Release;
begin
  if (Lock <> 0) and (Lock <> -1) then CloseHandle(Lock);
  Lock := 0;
end;

function Owner: String;
begin Result := IntToStr(ProcessId) + ' ' + IntToStr(Lock); end;

function Maintain(Path, Action: String): Boolean;
begin
  Result := RunTool(Path, '--maintenance ' + Action + ' ' + Owner + ' {#ManifestHash} ' + Quote(Root));
end;

function PowerShell: String;
var PS: String;
begin
  if IsWin64 then PS := ExpandConstant('{sysnative}') else PS := ExpandConstant('{sys}');
  Result := PS + '\WindowsPowerShell\v1.0\powershell.exe';
end;

function Schedule(Action: String): Boolean;
begin
  Result := RunTool(PowerShell,
    '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' +
    Quote(Root + '\app\Autostart-DayOnDisplay.ps1') + ' -InstallRoot ' + Quote(Root) + ' -Action ' + Action);
end;

{ Для проверки до установки запускаем только встроенный скрипт. }
function InspectSetup(Args: String; var Info: TArrayOfString): Boolean;
var Script, Report: String;
begin
  Script := ExpandConstant('{tmp}\Autostart-DayOnDisplay.ps1');
  Report := ExpandConstant('{tmp}\setup-check.txt');
  if not FileExists(Script) then ExtractTemporaryFile('Autostart-DayOnDisplay.ps1');
  if FileExists(Report) then DeleteFile(Report);
  Result := RunTool(PowerShell, '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' +
    Quote(Script) + ' -Action Inspect -Report ' + Quote(Report) + ' ' + Args) and
    LoadStringsFromFile(Report, Info) and (GetArrayLength(Info) >= 1);
end;

function HasOwnUninstaller(Dir: String): Boolean;
var Cmd: String;
begin
  Result := RegQueryStringValue(HKCU32, Key, 'UninstallString', Cmd) and
    (CompareText(Cmd, Quote(Dir + '\Uninstall.exe')) = 0);
end;

function ValidRegistration: Boolean;
var Location, Version: String;
begin
  Result := RegQueryStringValue(HKCU32, Key, 'InstallLocation', Location) and
    RegQueryStringValue(HKCU32, Key, 'DisplayVersion', Version) and
    ((Version = '{#Version}') or FileExists(Root + '\switch.json')) and (CompareText(RemoveBackslashUnlessRoot(Location), Root) = 0) and
    HasOwnUninstaller(Root);
end;

function Stage: Boolean;
begin Result := ExpandConstant('{param:STAGE|0}') = '1'; end;

function Fresh: Boolean;
begin Result := not Repair and not Stage; end;

function HasSwitch(Name: String): Boolean;
var I: Integer;
begin
  Result := True;
  for I := 1 to ParamCount do if Uppercase(ParamStr(I)) = Name then Exit;
  Result := False;
end;

function Chosen(Name: String): Boolean;
var I: Integer;
begin
  Result := WizardIsTaskSelected(Name);
  if not WizardSilent then Exit;
  for I := 1 to ParamCount do
    if Pos('/TASKS=', Uppercase(ParamStr(I))) = 1 then Exit;
  Result := False;
end;

function NewInstall: Boolean;
begin Result := Fresh and Ready and not Failed; end;

function DesktopLink: Boolean;
begin Result := NewInstall and Chosen('desktop'); end;

function DefaultPath(Param: String): String;
begin
  if Registered <> '' then Result := Registered
  else Result := ExpandConstant('{localappdata}\Programs\Day on Display');
end;

function InitializeSetup: Boolean;
var Info: TArrayOfString;
begin
  Result := False;
  if Stage then begin
    Result := WizardSilent and HasSwitch('/VERYSILENT') and HasSwitch('/SUPPRESSMSGBOXES') and
      HasSwitch('/NORESTART') and HasSwitch('/NOCLOSEAPPLICATIONS') and HasSwitch('/NORESTARTAPPLICATIONS');
    Exit;
  end;
  if ExpandConstant('{param:STAGE|0}') <> '0' then Exit;
  Repair := RegKeyExists(HKCU32, Key);
  if Repair then begin
    if not RegQueryStringValue(HKCU32, Key, 'InstallLocation', Registered) then Exit;
    Registered := RemoveBackslashUnlessRoot(Registered);
    if not HasOwnUninstaller(Registered) then begin
      SuppressibleMsgBox(CustomMessage('Ownership'), mbError, MB_OK, IDOK);
      Exit;
    end;
    if (Registered = '') or (Pos('"', Registered) <> 0) then Exit;
    if not InspectSetup('-RegisteredRoot ' + Quote(Registered), Info) then begin
      SuppressibleMsgBox(CustomMessage('Ownership'), mbError, MB_OK, IDOK);
      Exit;
    end;
    if Info[0] <> '{#Target}' then begin
      SuppressibleMsgBox(FmtMessage(CustomMessage('ArchitectureMismatch'), [Info[0], '{#Target}']),
        mbError, MB_OK, IDOK);
      Exit;
    end;
  end;
  Result := True;
end;

#include "wizard.iss"

function CheckStartup(Interactive: Boolean): String;
var Info: TArrayOfString; Choice: String;
begin
  Result := CustomMessage('TaskCheck');
  if not InspectSetup('', Info) then Exit;
  Log('Day on Display: startup ' + Info[0]);
  if Info[0] = 'Free' then begin
    if AcceptedTask = '' then Result := '' else Result := CustomMessage('TaskChanged');
    Exit;
  end;
  if GetArrayLength(Info) < 2 then Exit;
  if (Info[0] = 'Existing') and (GetArrayLength(Info) = 3) then begin
    if not Interactive then begin
      if (AcceptedTask <> '') and (AcceptedTask = Info[2]) then Result := ''
      else Result := CustomMessage('TaskChanged');
      Exit;
    end;
    if Chosen('startup') then Choice := CustomMessage('ChangeStartup')
    else Choice := CustomMessage('StopStartup');
    if TaskDialogMsgBox(CustomMessage('TaskTitle'), Info[1] + #13#10#13#10 +
       CustomMessage('StartupNote'), mbConfirmation,
       MB_YESNO, [CustomMessage('AbortSetup'), Choice], 0) = IDNO then begin
      AcceptedTask := Info[2];
      Result := '';
    end else begin
      Failed := True;
      PostMessage(WizardForm.Handle, $10, 0, 0);
    end;
    Exit;
  end;
  if Info[0] = 'Running' then
    Result := CustomMessage('TaskRunning') + #13#10 + Info[1]
  else
    Result := CustomMessage('TaskBlocked') + #13#10 + Info[1];
end;

function NextButtonClick(PageID: Integer): Boolean;
var Problem: String;
begin
  Result := True;
  if (PageID <> wpSelectTasks) or Repair or WizardSilent then Exit;
  AcceptedTask := '';
  Problem := CheckStartup(True);
  Result := Problem = '';
  if not Result and not Failed then MsgBox(Problem, mbError, MB_OK);
end;

function EmptyDirectory(Path: String): Boolean;
var F: TFindRec;
begin
  Result := True;
  if FindFirst(Path + '\*', F) then begin
    try
      repeat
        if (F.Name <> '.') and (F.Name <> '..') then begin Result := False; Break; end;
      until not FindNext(F);
    finally FindClose(F); end;
  end;
end;

function Attributes(Path: String): Integer;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function StagePath: Boolean;
var Base, ID, Parent, Path: String; Request: AnsiString; I: Integer;
begin
  Result := False;
  Base := ExpandConstant('{param:STAGEROOT|}');
  ID := ExpandConstant('{param:OPERATION|}');
  if (Length(ID) <> 32) or (Length(ExtractFileDrive(Base)) <> 2) or
     (Base <> ExpandFileName(Base)) then Exit;
  for I := 1 to Length(ID) do if Pos(ID[I], '0123456789abcdef') = 0 then Exit;
  Parent := Base + '\staging\' + ID;
  if (CompareText(Root, Parent + '\files') <> 0) or DirExists(Root) or FileExists(Root) then Exit;
  Path := Parent;
  while Length(Path) > 3 do begin
    if (Attributes(Path) and $410) <> $10 then Exit;
    Path := ExtractFileDir(Path);
  end;
  if not FileExists(Base + '\install.json') or not FileExists(Base + '\install.lock') then Exit;
  if (Attributes(Parent + '\request') and $410) <> 0 then Exit;
  if not LoadStringFromFile(Parent + '\request', Request) then Exit;
  Result := CompareText(String(Request), ID + ':{#ManifestHash}') = 0;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var Free, Total: Int64; Probe, InstalledVersion: String;
begin
  Result := CustomMessage('Destination');
  if Stage then begin
    if StagePath then Result := '';
    Exit;
  end;
  Release;
  if Guard = '' then begin
    ExtractTemporaryFile('guard.exe');
    Guard := ExpandConstant('{tmp}\guard.exe');
  end;
  if not RunTool(Guard, '--maintenance path ' + Quote(Root)) then Exit;
  if Repair then begin
    Result := CustomMessage('Existing');
    if RegQueryStringValue(HKCU32, Key, 'DisplayVersion', InstalledVersion) and
       (InstalledVersion <> '{#Version}') and not FileExists(Root + '\switch.json') then begin
      Result := FmtMessage(CustomMessage('DifferentVersion'), [InstalledVersion, '{#Version}']);
      Exit;
    end;
    if not ValidRegistration then Exit;
    if ExpandConstant('{param:REPAIR|0}') <> '1' then begin
      if WizardSilent then Exit;
      if MsgBox(CustomMessage('ConfirmRepair'), mbConfirmation, MB_YESNO) <> IDYES then Exit;
    end;
  end else begin
    Result := CheckStartup(False);
    if Result <> '' then Exit;
    Result := CustomMessage('Conflict');
    if DirExists(Root) and not EmptyDirectory(Root) then Exit;
    if FileExists(ExpandConstant('{userprograms}\Day on Display.lnk')) or
       FileExists(ExpandConstant('{userdesktop}\Day on Display.lnk')) then Exit;
  end;
  Result := CustomMessage('Access');
  if not ForceDirectories(Root) then Exit;
  if not GetSpaceOnDisk64(Root, Free, Total) then begin
    Result := CustomMessage('SpaceUnknown');
    Exit;
  end;
  if Free < RequiredBytes then begin
    Result := CustomMessage('LowSpace') + ' ' + SpaceText(IntToStr(Free div 1048576));
    Exit;
  end;
  Result := Acquire;
  if Result <> '' then Exit;
  CreatedLock := Fresh;
  Probe := Root + '\.write-' + IntToStr(ProcessId);
  if FileExists(Probe) or not SaveStringToFile(Probe, '1', False) or not DeleteFile(Probe) then begin
    Result := CustomMessage('Access');
    Release;
    if CreatedLock then DeleteFile(Root + '\install.lock');
    CreatedLock := False;
    Exit;
  end;
  if Repair and not Maintain(Guard,'repair') then begin
    Result := CustomMessage('Ownership');
    Exit;
  end;
  Result := '';
end;

procedure CopiedFile;
begin
  CopiedFiles := CopiedFiles + 1;
end;

procedure Barrier;
begin
  if not InCopy then RaiseException(CustomMessage('WrongStep'));
  if Stage then begin
    if Failed or (CopiedFiles <> {#ExpectedFiles}) then RaiseException(CustomMessage('Inventory'));
    Exit;
  end;
  Log('Day on Display: last mandatory file');
  { Считаем оболочку и файлы app. После пропуска не ждём слайды.
    Окончательная проверка хешей в FinishFiles остаётся обязательной. }
  if (CopiedFiles <> {#ExpectedFiles}) or (Lock = 0) or (Lock = -1) then begin
    StopSlides;
    Failed := True;
    Log(CustomMessage('Inventory'));
    if not WizardSilent then MsgBox(CustomMessage('Inventory'), mbError, MB_OK);
    WizardForm.CancelButton.OnClick(WizardForm.CancelButton);
    Exit;
  end;
  CompleteSlides;
end;

procedure FinishFiles;
var Updates: String;
begin
  if Failed or (ShowTour and (Seen <> AllSlides)) then RaiseException(CustomMessage('Cancelled'));
  Failed := True;
  if (CompareText(GetSHA256OfFile(Root + '\Uninstall.exe'), '{#EntryHash}') <> 0) or
     (CompareText(GetSHA256OfFile(Entry), '{#EntryHash}') <> 0) or
     (CompareText(GetSHA256OfFile(Root + '\payload.json'), '{#ManifestHash}') <> 0) then
    RaiseException(CustomMessage('Checksum'));
  if Stage then begin
    Ready := True;
    Failed := False;
    Exit;
  end;
  if Fresh then begin
    if not RunTool(ExpandConstant('{sys}\icacls.exe'), Quote(Root + '\app') + ' /grant *S-1-15-2-2:(OI)(CI)(RX)') then
      RaiseException(CustomMessage('Permission'));
    Updates := Flag(Chosen('updates'));
    if not RunTool(Entry, '--initialize-install ' + Owner + ' ' + Updates + ' ' + Updates) then RaiseException(CustomMessage('Inventory'));
  end else if not Maintain(Entry,'verify') then RaiseException(CustomMessage('RepairFailed'));
  Ready := True;
  Failed := False;
end;

procedure CurStepChanged(S: TSetupStep);
var Action: String;
begin
  InCopy := S = ssInstall;
  if Stage then begin
    if (S = ssDone) and Ready and not Failed then begin
      Failed := not SaveStringToFile(ExtractFileDir(Root) + '\complete',
        AnsiString(ExpandConstant('{param:OPERATION|}') + ':{#ManifestHash}'), False);
    end;
    Exit;
  end;
  if S = ssPostInstall then begin
    if not Ready then Failed := True;
    if NewInstall and (Chosen('startup') or (AcceptedTask <> '')) then begin
      if Chosen('startup') then Action := 'Enable' else Action := 'Disable';
      if AcceptedTask <> '' then Action := 'Transfer -ExpectedTask ' + AcceptedTask + ' -Startup ' + Action;
      Failed := not Schedule(Action);
      if Failed and not WizardSilent then MsgBox(CustomMessage('TaskError'), mbError, MB_OK);
    end;
    Release;
  end;
end;

function GetCustomSetupExitCode: Integer;
begin if Failed or not Ready then Result := 42 else Result := 0; end;

procedure UndoFile(Relative, Hash: String);
var Path, Dir: String;
begin
  Path := Root + '\app\' + Relative;
  Dir := ExtractFileDir(Path);
  if ((Attributes(Root + '\app') and $400) <> 0) or
     ((Attributes(Dir) and $400) <> 0) or ((Attributes(Path) and $400) <> 0) then Exit;
  if FileExists(Path) and (CompareText(GetSHA256OfFile(Path), Hash) = 0) then begin
    DeleteFile(Path);
    RemoveDir(Dir);
  end;
end;

procedure DeinitializeSetup;
begin
  if Stage then Exit;
  StopSlides;
  if CreatedLock and not Ready and (Lock > 0) and not FileExists(Root + '\install.json') then begin
    if InCopy and RunTool(Guard, '--maintenance path ' + Quote(Root)) then begin
      #include UndoList
      RemoveDir(Root + '\app');
    end;
    Release;
    DeleteFile(Root + '\install.lock');
  end else Release;
end;
