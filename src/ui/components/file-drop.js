import { el } from '../render.js';
import { icon } from '../icons.js';

export function createFileDrop(onFiles) {
  const input = el('input', { type: 'file', multiple: '', hidden: '', id: 'file-input' });
  const browse = el('button', { type: 'button', className: 'btn btn-secondary', onClick: () => input.click() }, icon('plus'), 'Choose files');
  const hint = el('p', { className: 'drop-hint' });
  const zone = el('div', { className: 'file-drop-zone' },
    el('span', { className: 'drop-icon' }, icon('upload')),
    hint,
    browse,
    input,
  );
  const send = (files) => {
    if (!browse.disabled && files?.length) onFiles(Array.from(files));
  };
  input.addEventListener('change', () => {
    send(input.files);
    input.value = '';
  });
  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = browse.disabled ? 'none' : 'copy';
    zone.classList.toggle('drag-over', !browse.disabled);
  });
  zone.addEventListener('dragleave', (event) => {
    if (!zone.contains(event.relatedTarget)) zone.classList.remove('drag-over');
  });
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('drag-over');
    send(event.dataTransfer?.files);
  });
  return {
    container: zone,
    setReady(ready) {
      browse.disabled = !ready;
      hint.textContent = ready ? 'Drop files here' : 'Invite someone to start sharing files.';
    },
  };
}
