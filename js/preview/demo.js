// Демонстрационный плейлист для браузерного превью.
  export function createDemo({ params, runtime, player, setDemoLyrics, applyFocus }) {
    const pad = (n) => String(n).padStart(2, '0');
    const { state: media, control, setThumb, setPlayback, queueCommit } = player;
    // Явно включаемое браузерное демо

    function demoArt([h1, h2, h3]) {
      const S = 240;
      const c = document.createElement('canvas');
      c.width = c.height = S;
      const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, S, S);
      g.addColorStop(0, `hsl(${h1} 70% 46%)`);
      g.addColorStop(1, `hsl(${h2} 62% 20%)`);
      x.fillStyle = g;
      x.fillRect(0, 0, S, S);
      const r = x.createRadialGradient(170, 70, 0, 170, 70, 150);
      r.addColorStop(0, `hsl(${h3} 85% 66% / .95)`);
      r.addColorStop(1, `hsl(${h3} 85% 66% / 0)`);
      x.fillStyle = r;
      x.fillRect(0, 0, S, S);
      x.beginPath();
      x.arc(84, 156, 44, 0, Math.PI * 2);
      x.fillStyle = `hsl(${h1} 35% 93% / .85)`;
      x.fill();
      return c.toDataURL('image/jpeg', 0.9);
    }

    function startDemo() {
      const tracks = [
        { title: 'Low Tide', artist: 'Northern Rooms', album: 'Coastlines', hues: [214, 250, 188], dur: 214 },
        { title: 'Afterglow, Slowly', artist: 'Mira Sol', album: 'Warm Rooms', hues: [16, 338, 38], dur: 187 },
        { title: 'Paper Lanterns', artist: 'The Quiet Hours', album: 'Small Lights', hues: [150, 96, 204], dur: 241 },
      ].map((t) => ({ ...t, art: demoArt(t.hues) }));
      const hold = params.get('demo') === 'hold';
      let i = 0;
      let timer = 0;

      function play(n) {
        i = (n + tracks.length) % tracks.length;
        const t = tracks[i];
        player.demoTrack(t, t.dur * (0.22 + Math.random() * 0.35));
        setThumb(t.art);
        setPlayback('playing');
        if (params.get('state') === 'paused') setPlayback('paused');
        queueCommit(120);
        clearTimeout(timer);
        if (!hold) timer = setTimeout(() => play(i + 1), 28000);
      }

      // Демонстрационные строки с вымышленным текстом не требуют запросов реальных песен.
      const VERSES = {
        'Low Tide': ['the tide goes out without a sound', 'it takes the noise and leaves the light', 'we let the evening find its pace', '',
          'a harbor hum, a slower heart', 'nothing here is asking anything', 'just water writing on the stone', 'and time that doesn’t need to run'],
        'Afterglow, Slowly': ['the room stays gold for one more hour', 'we leave the windows open wide', 'a little warmth to carry home', '',
          'the street lights learn our names again', 'the day folds softly into dusk', 'and every sound becomes a song'],
        'Paper Lanterns': ['small lights rising over water', 'each one holding something kind', 'we write the wishes, let them go', '',
          'the river carries what we keep', 'the night is wide enough for both', 'paper lanterns, patient hearts'],
      };
      setDemoLyrics((title) => {
        const t = tracks.find((x) => x.title === title);
        const verse = VERSES[title];
        if (!t || !verse) return null;
        const out = [];
        for (let s = 6, n = 0; s < t.dur - 4; s += 4.6, n++) {
          out.push(`[${pad(Math.floor(s / 60))}:${(s % 60).toFixed(2).padStart(5, '0')}]${verse[n % verse.length]}`);
        }
        return out.join('\n');
      });

      control.demo = (cmd) => {
        if (cmd === 'next') play(i + 1);
        else if (cmd === 'prev') play(i - 1);
        else if (cmd === 'playpause') setPlayback(media.state === 'playing' ? 'paused' : 'playing');
      };
      control.available = true;

      if (!runtime.focus) {
        runtime.focus = 'Ship the onboarding redesign; Reply to design feedback; 30 minutes of reading';
        applyFocus();
      }

      setTimeout(() => play(Number(params.get('track')) || 0), 600);
    }

    return { start: startDemo };
  }
