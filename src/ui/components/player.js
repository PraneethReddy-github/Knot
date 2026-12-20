import { el } from '../render.js';
import { icon } from '../icons.js';
import { formatTime } from '../../utils/format.js';

function updateText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

export function createPlayer(room) {
  const { isHost, sync } = room;
  const video = el('video', { id: 'knot-video', playsinline: '', preload: 'metadata' });
  video.muted = !isHost;

  const fileInput = el('input', { type: 'file', accept: 'video/*', hidden: '' });
  fileInput.addEventListener('change', () => {
    const [file] = fileInput.files;
    if (file) room.streamVideo(file);
    fileInput.value = '';
  });

  const chooseButton = el('button', {
    id: 'select-video-btn', type: 'button', className: 'btn btn-primary', onClick: () => fileInput.click(),
  }, icon('plus'), 'Choose video');
  const title = el('strong', { role: 'status' });
  const detail = el('p');
  const placeholder = el('div', { className: 'video-placeholder', id: 'video-placeholder' },
    icon('video'), title, detail, isHost ? chooseButton : null,
  );
  const stage = el('div', { className: 'video-stage' }, video, placeholder);

  let playbackError = false;
  const playButton = el('button', {
    id: 'video-play-btn', type: 'button', className: 'btn btn-ghost btn-icon',
    onClick: () => {
      if (isHost) {
        if (video.paused || video.ended) room.hostPlay();
        else room.hostPause();
      } else {
        video.play().catch(() => {
          playbackError = true;
          update();
        });
      }
    },
  });
  const volumeButton = el('button', {
    id: 'video-volume-btn', type: 'button', className: 'btn btn-ghost btn-icon',
    onClick: () => { video.muted = !video.muted; },
  });
  const fullscreenButton = el('button', {
    type: 'button', className: 'btn btn-ghost btn-icon', 'aria-label': 'Full screen', title: 'Full screen',
    onClick: () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else if (container.requestFullscreen) container.requestFullscreen().catch(() => {});
      else video.webkitEnterFullscreen?.();
    },
  }, icon('fullscreen'));
  const timeline = isHost
    ? el('input', { type: 'range', className: 'video-seek', 'aria-label': 'Seek video', min: '0', step: '0.1' })
    : el('progress', { className: 'video-seek', 'aria-label': 'Host playback position' });
  if (isHost) timeline.addEventListener('input', () => room.hostSeek(Number(timeline.value)));
  const clock = el('span', { className: 'video-time' });
  const controls = el('div', { className: 'video-controls', role: 'group', 'aria-label': 'Video controls' },
    playButton, timeline, clock, volumeButton, fullscreenButton,
  );

  const mediaName = el('strong', { className: 'video-name' });
  const status = el('p', { className: 'video-status', role: 'status' });
  const actions = isHost ? el('div', { className: 'video-actions' },
    el('button', { type: 'button', className: 'btn btn-ghost', onClick: () => fileInput.click() }, icon('replace'), 'Replace'),
    el('button', {
      type: 'button', className: 'btn btn-ghost',
      onClick: () => {
        room.stopVideo();
        chooseButton.focus();
      },
    }, icon('stop'), 'Stop'),
  ) : null;
  const file = el('div', { className: 'video-file' },
    el('div', { className: 'video-file-details' }, mediaName, status), actions,
  );
  const container = el('div', { className: 'video-container', id: 'video-container' }, stage, controls, file, fileInput);

  const setIcon = (button, label, name) => {
    if (button.getAttribute('aria-label') === label) return;
    button.setAttribute('aria-label', label);
    button.title = label;
    button.replaceChildren(icon(name));
  };
  const update = () => {
    const state = sync.state;
    const hasFile = Boolean(state.streamId);
    const ready = hasFile && (isHost || Boolean(video.srcObject));
    stage.dataset.state = ready ? 'ready' : 'empty';
    video.hidden = !ready;
    placeholder.hidden = ready;
    controls.hidden = !ready;
    file.hidden = !hasFile;
    fullscreenButton.hidden = !document.fullscreenEnabled && !video.webkitEnterFullscreen;

    if (!ready) {
      chooseButton.hidden = !sync.canCapture || sync.loading;
      if (sync.loading) {
        updateText(title, 'Opening video…');
        updateText(detail, '');
      } else if (isHost) {
        updateText(title, sync.canCapture ? 'No video selected' : 'Video sharing unavailable');
        updateText(detail, sync.error || (sync.canCapture
          ? 'Choose a video to play for everyone in the room.'
          : 'Open the room in a browser that supports video capture, such as Chrome.'));
      } else {
        updateText(title, hasFile ? 'Connecting to video…' : 'Waiting for the host');
        updateText(detail, hasFile ? '' : 'The host can choose a video to play here.');
      }
    }

    if (!hasFile) return;
    if (mediaName.textContent !== state.mediaName) {
      mediaName.textContent = state.mediaName;
      mediaName.title = state.mediaName;
    }
    const playback = state.ended ? 'Ended' : state.playing ? 'Playing' : state.position ? 'Paused' : 'Ready';
    const message = sync.error || (playbackError ? 'Press Play stream to try again.' : playback);
    const description = ready ? message : 'Connecting';
    updateText(status, description);

    const position = formatTime(state.position);
    timeline.hidden = state.duration === null;
    if (state.duration !== null) {
      timeline.max = state.duration;
      timeline.value = state.position;
      if (isHost) timeline.setAttribute('aria-valuetext', position);
    }
    updateText(clock, state.duration === null ? position : `${position} / ${formatTime(state.duration)}`);
    playButton.hidden = !isHost && (!video.paused || state.ended);
    if (isHost && !video.paused && !video.ended) setIcon(playButton, 'Pause', 'pause');
    else setIcon(playButton, isHost ? 'Play' : 'Play stream', 'play');
    setIcon(volumeButton, video.muted ? 'Unmute' : 'Mute', video.muted ? 'mute' : 'volume');
  };

  for (const event of ['play', 'pause', 'volumechange', 'emptied']) video.addEventListener(event, update);
  video.addEventListener('playing', () => {
    playbackError = false;
    update();
  });
  room.once('room:left', sync.on('change', update));
  room.setVideoElement(video);
  update();
  return { container, video };
}
