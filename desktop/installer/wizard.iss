const
  RequiredBytes = {#Bytes} + 16777216;
  SlideCount = 7;
  SlideDurationMs = 5000;
  AllSlides = (1 shl SlideCount) - 1;
var
  Waiting, Live, Inactive: Boolean;
  Slide, Seen: Integer;
  Started, LastPress: Cardinal;
  Timer: UINT_PTR;
  Heading: TNewStaticText;
  Picture: TBitmapImage;
  Previous, ForwardButton: TNewButton;

function ShowTour: Boolean;
begin Result := Fresh and not WizardSilent; end;

function SpaceText(Available: String): String;
begin
  Result := FmtMessage(CustomMessage('Space'), [IntToStr((RequiredBytes + 1048575) div 1048576), Available]);
end;

procedure SpaceChanged(Sender: TObject);
var Free, Total: Int64; Available, Drive: String;
begin
  Drive := ExtractFileDrive(WizardForm.DirEdit.Text);
  Available := '—';
  if (Length(Drive) = 2) and GetSpaceOnDisk64(Drive + '\', Free, Total) then
    Available := IntToStr(Free div 1048576);
  WizardForm.DiskSpaceLabel.Caption := SpaceText(Available);
end;

procedure InitializeWizard;
begin
  if Stage then Exit;
  WizardForm.DirEdit.OnChange := @SpaceChanged;
  if ShowTour then ExtractTemporaryFiles('{tmp}\tour-*.png');
end;

function Tick: Cardinal; external 'GetTickCount@kernel32.dll stdcall';
function SetTimer(W: HWND; N: UINT_PTR; Delay: UINT; CB: NativeInt): UINT_PTR; external 'SetTimer@user32.dll stdcall';
function KillTimer(W: HWND; N: UINT_PTR): Boolean; external 'KillTimer@user32.dll stdcall';
function IsIconic(W: HWND): Boolean; external 'IsIconic@user32.dll stdcall';
function Available(W: HWND): Boolean; external 'IsWindowEnabled@user32.dll stdcall';

procedure StopSlides;
begin
  Live := False;
  if Timer <> 0 then KillTimer(0, Timer);
  Timer := 0;
end;

procedure RefreshButtons;
begin
  { Не отдаём фокус кнопке отмены при достижении края. }
  if (Slide = 1) and (WizardForm.ActiveControl = Previous) then WizardForm.ActiveControl := ForwardButton;
  if (Slide = SlideCount) and (WizardForm.ActiveControl = ForwardButton) then WizardForm.ActiveControl := Previous;
  Previous.Enabled := Slide > 1;
  ForwardButton.Enabled := Slide < SlideCount;
  if Waiting then WizardForm.StatusLabel.Caption := CustomMessage('Waiting')
  else if Seen = AllSlides then WizardForm.StatusLabel.Caption := CustomMessage('Copying');
end;

procedure PaintSlide;
begin
  Picture.Visible := False;
  try
    Picture.PngImage.LoadFromFile(ExpandConstant('{tmp}\tour-') + IntToStr(Slide) + '.png');
    Picture.Visible := True;
  except
    StopSlides;
    Failed := True;
    Log(GetExceptionMessage);
    MsgBox(CustomMessage('Inventory'), mbError, MB_OK);
    WizardForm.CancelButton.OnClick(WizardForm.CancelButton);
    Exit;
  end;
  Heading.Caption := IntToStr(Slide) + ' / ' + IntToStr(SlideCount) + '    ' +
    CustomMessage('Hint' + IntToStr(Slide));
  Started := Tick;
  Inactive := False;
  RefreshButtons;
  Log('Slide ' + IntToStr(Slide));
end;

function VisibleSlide: Boolean;
begin
  { Смена активного окна не прерывает показ на втором мониторе. }
  Result := Available(WizardForm.Handle)
    and not IsIconic(WizardForm.Handle) and Heading.Showing and Picture.Visible;
end;

procedure Press(Sender: TObject);
begin
  if not Live or not VisibleSlide or ((LastPress <> 0) and (Tick - LastPress < 400)) then Exit;
  LastPress := Tick;
  { Назад можно вернуться и в течение последних шести секунд. }
  if (Sender = ForwardButton) and ((Seen and (1 shl (Slide - 1))) = 0) then Exit;
  if (Sender = Previous) and (Slide > 1) then Slide := Slide - 1
  else if (Sender = ForwardButton) and (Slide < SlideCount) then Slide := Slide + 1
  else Exit;
  Log('Tour manual ' + IntToStr(Slide));
  PaintSlide;
end;

procedure OnTimer(W: HWND; M: UINT; N: UINT_PTR; T: DWORD);
var Bit: Integer; Dwell: Cardinal;
begin
  if not Live then Exit;
  if not VisibleSlide then begin
    if not Inactive then Log('Tour inactive ' + IntToStr(Slide));
    Inactive := True;
    Exit;
  end;
  if Inactive then begin
    Inactive := False;
    Started := Tick;
    Log('Tour active ' + IntToStr(Slide));
  end;
  Bit := 1 shl (Slide - 1);
  { У последнего кадра нет следующего перехода. Дай его рассмотреть до финала. }
  if Slide = SlideCount then Dwell := SlideDurationMs else Dwell := 350;
  if ((Seen and Bit) = 0) and (Tick - Started >= Dwell) then begin
    Seen := Seen or Bit;
    Log('Visited ' + IntToStr(Slide));
    RefreshButtons;
  end;
  if (Slide < SlideCount) and (Tick - Started >= SlideDurationMs) then begin
    Slide := Slide + 1;
    Log('Tour automatic ' + IntToStr(Slide));
    PaintSlide;
  end;
end;

function Button(Parent: TWinControl; X, Y, Width: Integer; Caption: String): TNewButton;
begin
  Result := TNewButton.Create(Parent);
  Result.Parent := Parent;
  Result.SetBounds(X, Y, Width, ScaleY(27));
  Result.Caption := Caption;
  Result.OnClick := @Press;
end;

procedure MakeSlides(Parent: TWinControl; Y: Integer);
var Width, Gap, Height: Integer;
begin
  Gap := ScaleX(8);
  Height := Parent.ClientWidth * 184 div 480;
  if Height > Parent.ClientHeight - Y - ScaleY(35) then
    Height := Parent.ClientHeight - Y - ScaleY(35);
  Width := Height * 480 div 184;
  Picture := TBitmapImage.Create(Parent);
  Picture.Parent := Parent;
  Picture.Stretch := True;
  Picture.SetBounds((Parent.ClientWidth - Width) div 2, Y, Width, Height);
  { Английское название в верхней части кадра доступно и как текст. }
  Heading := TNewStaticText.Create(Parent);
  Heading.Parent := Parent;
  Heading.ShowAccelChar := False;
  Heading.Color := $2B1810;
  Heading.Font.Color := clWhite;
  Heading.Font.Style := [fsBold];
  Heading.SetBounds(Picture.Left + ScaleX(14), Y + ScaleY(6), Width - ScaleX(28), ScaleY(20));
  Y := Y + Height + ScaleY(8);
  Width := (Parent.ClientWidth - Gap) div 2;
  Previous := Button(Parent, 0, Y, Width, CustomMessage('Back'));
  ForwardButton := Button(Parent, Width + Gap, Y, Width, CustomMessage('Next'));
  Live := True;
  PaintSlide;
end;

procedure CurPageChanged(PageID: Integer);
begin
  if Stage then Exit;
  if PageID = wpSelectDir then SpaceChanged(nil);
  if PageID = wpFinished then Log('Day on Display: finished');
  if (PageID <> wpInstalling) or not ShowTour then Exit;
  Slide := 1;
  MakeSlides(WizardForm.InstallingPage, WizardForm.ProgressGauge.Top +
    WizardForm.ProgressGauge.Height + ScaleY(8));
  if not Live then Exit;
  WizardForm.ActiveControl := ForwardButton;
  Timer := SetTimer(0, 0, 70, CreateCallback(@OnTimer));
  if Timer = 0 then begin
    Failed := True;
    WizardForm.CancelButton.OnClick(WizardForm.CancelButton);
  end;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := Stage or (Repair and (PageID = wpWelcome)) or ((PageID = wpFinished) and (Failed or not Ready));
end;

{ SetupArchitecture=x86. MSG с резервным полем для Win32. }
type
  TThreadMessage = record
    Window, Kind, WParam, LParam, Time, X, Y, Reserved: Integer;
  end;
function ReadMessage(var Msg: TThreadMessage; W: HWND; First, Last: Cardinal): Integer;
  external 'GetMessageW@user32.dll stdcall';
function DialogKey(W: HWND; var Msg: TThreadMessage): Boolean;
  external 'IsDialogMessageW@user32.dll stdcall';
function KeyState(Key: Integer): SmallInt;
  external 'GetKeyState@user32.dll stdcall';
function TranslateKey(var Msg: TThreadMessage): Boolean;
  external 'TranslateMessage@user32.dll stdcall';
function Dispatch(var Msg: TThreadMessage): Integer;
  external 'DispatchMessageW@user32.dll stdcall';
procedure QuitThread(Code: Integer);
  external 'PostQuitMessage@user32.dll stdcall';

procedure CancelButtonClick(PageID: Integer; var Cancel, Confirm: Boolean);
begin
  if Stage then Failed := True;
  if Failed then begin
    Cancel := True;
    Confirm := False;
  end else if Waiting then begin
    { Inno спрашивает подтверждение после этого события. Нам нужен ответ до выхода из ожидания. }
    Confirm := False;
    Cancel := MsgBox(SetupMessage(msgExitSetupMessage), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
    Started := Tick;
    if Cancel then Failed := True;
  end;
end;

{ Вложенная страница VCL не входит в стандартный обход IsDialogMessage. }
procedure MoveFocus;
var Buttons: array[0..2] of TNewButton; I, Step, Current: Integer;
begin
  Buttons[0] := Previous;
  Buttons[1] := ForwardButton;
  Buttons[2] := WizardForm.CancelButton;
  Current := 0;
  for I := 0 to 2 do
    if WizardForm.ActiveControl = Buttons[I] then Current := I;
  if KeyState(16) < 0 then Step := 2 else Step := 1;
  for I := 1 to 3 do begin
    Current := (Current + Step) mod 3;
    if Buttons[Current].Enabled and Buttons[Current].Visible then begin
      WizardForm.ActiveControl := Buttons[Current];
      Exit;
    end;
  end;
end;

{ Блокирующее чтение очереди потока, включая WM_TIMER без HWND.
  Остаёмся в ssInstall, не вызываем NextButton из обработчиков показа. }
procedure CompleteSlides;
var Msg: TThreadMessage; Code: Integer;
begin
  if not ShowTour then Exit;
  Waiting := Seen <> AllSlides;
  if Waiting then WizardForm.FilenameLabel.Caption := '';
  RefreshButtons;
  Log('Tour wait ' + IntToStr(Seen));
  while Live and not Failed and (Seen <> AllSlides) do begin
    Code := ReadMessage(Msg, 0, 0, 0);
    if Code <= 0 then begin
      if Code = 0 then QuitThread(Msg.WParam);
      Break;
    end;
    if (Msg.Kind = $100) and ((Msg.LParam and $40000000) <> 0) and
      ((Msg.WParam = 13) or (Msg.WParam = 27)) then Continue;
    if (Msg.Kind = $100) and (Msg.WParam = 9) then MoveFocus
    else if (Msg.Kind = $100) and (Msg.WParam = 27) then
      WizardForm.CancelButton.OnClick(WizardForm.CancelButton)
    else if (Msg.Kind = $100) and (Msg.WParam = 13) then begin
      if WizardForm.ActiveControl = WizardForm.CancelButton then
        WizardForm.CancelButton.OnClick(WizardForm.CancelButton)
      else Press(WizardForm.ActiveControl);
    end else begin
      if (Msg.Kind >= $100) and (Msg.Kind <= $109) and DialogKey(WizardForm.Handle, Msg) then Continue;
      TranslateKey(Msg);
      Dispatch(Msg);
    end;
  end;
  Waiting := False;
  StopSlides;
  if not Failed and (Seen <> AllSlides) then begin
    Failed := True;
    WizardForm.CancelButton.OnClick(WizardForm.CancelButton);
  end;
end;
