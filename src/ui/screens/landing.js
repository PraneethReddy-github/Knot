import { el, mount } from '../render.js';
import { icon } from '../icons.js';
import { getIdentity, getInitial, updateIdentity } from '../../utils/identity.js';
import { ROOM_CODE_LENGTH, isRoomCode } from '../../core/room-code.js';

export function renderLanding(app, { onCreateRoom, onJoinRoom, onCancel, pending, error, code }) {
  const nameInput = el('input', {
    id: 'name-input', className: 'input-field', maxlength: 40, value: getIdentity().name,
    autocomplete: 'nickname',
  });
  const selfMark = el('span', { className: 'connection-self' }, getInitial(nameInput.value));
  const codeInput = el('input', {
    id: 'join-code-input', className: 'input-field code-input', maxlength: ROOM_CODE_LENGTH,
    placeholder: 'ABC23', value: code || '', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false',
  });
  const notice = el('p', { className: 'form-notice', role: 'status' }, error || pending || '');
  if (error) notice.dataset.state = 'error';
  const feedback = el('div', { className: 'entry-feedback' }, notice,
    pending ? el('button', { type: 'button', className: 'btn btn-ghost', onClick: onCancel }, 'Cancel') : null,
  );
  feedback.hidden = !error && !pending;

  const saveName = () => {
    nameInput.value = updateIdentity({ name: nameInput.value }).name;
    selfMark.textContent = getInitial(nameInput.value);
  };
  nameInput.addEventListener('input', () => { selfMark.textContent = getInitial(nameInput.value.trim()); });
  nameInput.addEventListener('change', saveName);
  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    codeInput.removeAttribute('aria-invalid');
    feedback.hidden = true;
  });

  const create = el('button', { type: 'button', className: 'btn btn-primary', id: 'create-room-btn', onClick: () => {
    saveName();
    onCreateRoom();
  } }, icon('plus'), 'Create room');
  const join = el('button', { type: 'submit', className: 'btn btn-secondary', id: 'join-btn' }, 'Join', icon('arrow'));
  for (const control of [nameInput, codeInput, create, join]) control.disabled = Boolean(pending);

  const form = el('form', { className: 'entry-form', noValidate: '', onSubmit: (event) => {
    event.preventDefault();
    if (!isRoomCode(codeInput.value)) {
      codeInput.setAttribute('aria-invalid', 'true');
      notice.dataset.state = 'error';
      notice.textContent = `Enter the ${ROOM_CODE_LENGTH}-character code from your host.`;
      feedback.hidden = false;
      codeInput.focus();
      return;
    }
    saveName();
    onJoinRoom(codeInput.value);
  } },
    el('div', { className: 'entry-start' },
      el('div', { className: 'entry-field' },
        el('label', { for: 'name-input' }, 'Display name'),
        nameInput,
      ),
      create,
    ),
    el('div', { className: 'entry-field entry-join-field' },
      el('label', { for: 'join-code-input' }, 'Room code'),
      el('div', { className: 'entry-join' }, codeInput, join),
    ),
    feedback,
  );

  mount(app, el('div', { className: 'landing-shell' },
    el('header', { className: 'topbar' },
      el('div', { className: 'brand' }, el('img', { src: '/knot.svg', alt: '', width: 24, height: 24 }), 'Knot'),
    ),
    el('main', { className: 'landing-main' },
      el('div', { className: 'entry-heading' },
        el('h1', {}, 'Share a room'),
        el('p', {}, 'Send files and watch videos with the people you invite.'),
      ),
      el('div', { className: 'entry-layout' },
        form,
        el('aside', { className: 'room-guide', 'aria-labelledby': 'room-guide-title' },
          el('h2', { id: 'room-guide-title' }, 'Inside a room'),
          el('div', { className: 'connection-map', 'aria-hidden': 'true' },
            el('div', { className: 'connection-point' }, selfMark, el('span', {}, 'You')),
            el('div', { className: 'connection-point connection-room' },
              el('span', {}, el('img', { src: '/knot.svg', alt: '', width: 23, height: 23 })), el('span', {}, 'Room')),
            el('div', { className: 'connection-point' }, el('span', {}, icon('people')), el('span', {}, 'Guests')),
          ),
          el('dl', { className: 'room-guide-details' },
            el('div', {}, icon('link'), el('dt', {}, 'Invite'), el('dd', {}, 'Send a link or a five-character code.')),
            el('div', {}, icon('file'), el('dt', {}, 'Share'), el('dd', {}, 'Offer files to one person or everyone.')),
            el('div', {}, icon('video'), el('dt', {}, 'Watch'), el('dd', {}, 'The host plays a video for the room.')),
          ),
        ),
      ),
    ),
  ));
}
