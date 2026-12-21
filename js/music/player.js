// Плеер владеет треком, timeline и командами. Playback подтверждает хост, а не ответ отправки системной медиаклавиши.
  export function createPlayer({ settings, emit, onCommit, onCover, onControlsChange, sendDesktopCommand }) {
    // Состояние внешнего плеера

    const media = {
      enabled: true, title: '', artist: '', album: '', thumb: '',
      state: 'stopped', position: 0, duration: 0, stamp: 0,
    };
    const desktopGapGrace = 1200;
    const desktopCoverGrace = 500;
    let desktopSession = '';
    let desktopGapTimer = 0;
    let heldCoverTimer = 0;
    let desktopCoverPending = false;
    let desktopToken = '';
    let desktopRate = 1;
    let desktopTimelineRevision = 0;

    function currentPosition() {
      let p = media.position;
      if (media.state === 'playing' && !desktopGapTimer) p += (performance.now() - media.stamp) / 1000 * desktopRate;
      return media.duration > 0 ? Math.min(p, media.duration) : p;
    }

    const wantVisible = () => settings.showPill && media.enabled && !!media.title && media.state !== 'stopped';
    const barsMode = () => (media.state === 'paused' ? 'pause' : settings.visualizer ? 'live' : 'none');

    let commitTimer = 0;
    function queueCommit(delay) {
      clearTimeout(commitTimer);
      commitTimer = setTimeout(onCommit, delay == null ? 180 : delay);
    }

    function setPlayback(state) {
      const prev = media.state;
      if (state === prev) return;
      if (prev === 'playing') media.position = currentPosition();
      media.stamp = performance.now();
      media.state = state;
      // Короткую остановку между треками показываем с задержкой, чтобы карточка не мигала.
      queueCommit(state === 'stopped' ? 2500 : 120);
    }

    const trackKey = () => `${media.artist}|${media.title}`.toLowerCase();

    // В удерживаемом демо позиция зацикливается до переключения трека.
    const LOOP_GRACE = 2;
    function followLoop() {
      if (!control.demo || media.state !== 'playing' || !(media.duration > 0)) return;
      const p = media.position + (performance.now() - media.stamp) / 1000;
      if (p < media.duration + LOOP_GRACE) return;
      media.position = p % media.duration;
      media.stamp = performance.now();
    }

    function setThumb(src, commitDelay) {
      if (src === media.thumb) return;
      media.thumb = src || '';
      onCover(media.thumb);
      queueCommit(commitDelay);
    }

    const displayCover = () => media.thumb;

    const control = { available: false, demo: null };
    const desktopActions = { prev: 'previous', playpause: 'playPause', next: 'next' };
    let desktopControls = {};
    const canCommand = cmd => sendDesktopCommand
      ? !desktopGapTimer && !!desktopToken && desktopControls[desktopActions[cmd]] === true
      : control.available;

    function command(cmd) {
      if (sendDesktopCommand) {
        if (canCommand(cmd)) sendDesktopCommand({ token: desktopToken, action: cmd });
      } else control.demo?.(cmd);
    }

    function desktopSnapshot(snapshot) {
      const session = snapshot.enabled === true && typeof snapshot.sessionId === 'string' ? snapshot.sessionId : '';
      const validTrack = snapshot.enabled === true && typeof snapshot.token === 'string' && !!snapshot.token &&
        typeof snapshot.title === 'string' && !!snapshot.title.trim() && ['playing', 'paused'].includes(snapshot.state);
      const sessionChanged = session !== desktopSession;
      if (!validTrack && session && !sessionChanged && desktopToken && settings.showPill) {
        if (!desktopGapTimer) {
          media.position = currentPosition();
          desktopGapTimer = setTimeout(() => {
            desktopGapTimer = 0;
            applyDesktopSnapshot({});
          }, desktopGapGrace);
          onControlsChange();
          emit('helper');
        }
        return;
      }

      const resumeTimeline = !!desktopGapTimer;
      clearTimeout(desktopGapTimer);
      desktopGapTimer = 0;
      desktopSession = session;
      applyDesktopSnapshot(validTrack ? snapshot : {}, resumeTimeline, sessionChanged);
    }

    // Применяем цельный снимок трека. Обложка может прийти позже с тем же токеном.
    function applyDesktopSnapshot(snapshot, resumeTimeline = false, sessionChanged = false) {
      const token = snapshot.token || '';
      const trackChanged = sessionChanged || token !== desktopToken;
      const { title, artist, album } = snapshot;
      const nextTitle = token && typeof title === 'string' ? title : '';
      const nextArtist = token && typeof artist === 'string' ? artist : '';
      const nextAlbum = token && typeof album === 'string' ? album : '';
      const playback = token && ['playing', 'paused'].includes(snapshot.state) ? snapshot.state : 'stopped';
      const prevDuration = media.duration;
      const controlsChanged = resumeTimeline || Object.values(desktopActions).some(key => desktopControls[key] !== (token ? snapshot.controls?.[key] : undefined));
      const metadataChanged = trackChanged || nextTitle !== media.title || nextArtist !== media.artist || nextAlbum !== media.album;
      const playbackChanged = playback !== media.state;
      desktopToken = token;
      desktopControls = token ? snapshot.controls || {} : {};
      control.available = Object.values(desktopActions).some(key => desktopControls[key] === true);
      media.enabled = !!token;
      media.title = nextTitle;
      media.artist = nextArtist;
      media.album = nextAlbum;
      media.state = playback;
      const hasTimeline = snapshot.hasTimeline === true && token && Number.isFinite(snapshot.duration) && snapshot.duration > 0 &&
        Number.isFinite(snapshot.position) && snapshot.position >= 0;
      const duration = hasTimeline ? snapshot.duration : 0;
      const position = hasTimeline ? Math.min(snapshot.position, duration) : 0;
      const rate = hasTimeline && Number.isFinite(snapshot.rate) && snapshot.rate > 0 ? snapshot.rate : 1;
      const revision = hasTimeline && Number.isSafeInteger(snapshot.timelineRevision) && snapshot.timelineRevision > 0 ? snapshot.timelineRevision : 0;
      if (resumeTimeline || trackChanged || playbackChanged || duration !== prevDuration || position !== media.position || rate !== desktopRate || revision !== desktopTimelineRevision) {
        const age = hasTimeline && playback === 'playing' && Number.isFinite(snapshot.positionAgeMs) && snapshot.positionAgeMs > 0
          ? snapshot.positionAgeMs : 0;
        media.position = position;
        media.duration = duration;
        desktopRate = rate;
        desktopTimelineRevision = revision;
        media.stamp = performance.now() - age;
      }
      const wasCoverPending = desktopCoverPending;
      desktopCoverPending = !!token && snapshot.coverPending === true;
      if (trackChanged || typeof snapshot.thumbnail === 'string' || wasCoverPending !== desktopCoverPending) {
        const thumbnail = token && typeof snapshot.thumbnail === 'string' &&
          /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(snapshot.thumbnail) ? snapshot.thumbnail : '';
        if (thumbnail || sessionChanged || !token) {
          clearTimeout(heldCoverTimer);
          heldCoverTimer = 0;
          setThumb(thumbnail, 0);
        } else if (trackChanged && media.thumb) {
          // Оставляем картинку и её палитру, пока помощник проверяет обложку нового трека.
          clearTimeout(heldCoverTimer);
          heldCoverTimer = setTimeout(() => {
            heldCoverTimer = 0;
            if (!desktopCoverPending) setThumb('', 0);
          }, desktopCoverGrace);
        } else if (!desktopCoverPending && !heldCoverTimer) {
          setThumb('', 0);
        }
      }
      if (controlsChanged) { onControlsChange(); emit('helper'); }
      if (metadataChanged || controlsChanged || playbackChanged || prevDuration !== media.duration) queueCommit(0);
    }

    // state доступен потребителям для чтения; изменение трека и timeline проходит через методы плеера.
    return {
      state: media, control, currentPosition, wantVisible, barsMode, trackKey, displayCover,
      queueCommit, setPlayback, setThumb, followLoop, command, canCommand, desktopSnapshot,
      desktopTrackToken: () => desktopToken,
      // Превью ведёт собственную позицию.
      demoTrack(track, position) {
        media.title = track.title;
        media.artist = track.artist;
        media.album = track.album;
        media.duration = track.dur;
        media.position = position;
        media.stamp = performance.now();
      },
    };
  }
