import { el } from '../render.js';

export function showToast(message, type = 'info', duration = 4500) {
  const container = document.getElementById('toast-container');
  const toast = el('div', { className: 'toast-item', dataset: { type } }, message);
  container.append(toast);
  setTimeout(() => toast.remove(), duration);
}
