const paths = {
  plus: 'M12 5v14M5 12h14',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  link: 'M10 13.5a4 4 0 0 0 5.7.2l3.5-3.5a4 4 0 0 0-5.7-5.7L12 6m2 4.5a4 4 0 0 0-5.7-.2l-3.5 3.5a4 4 0 0 0 5.7 5.7L12 18',
  leave: 'M10 4H5v16h5m5-12 4 4-4 4m-6-4h10',
  upload: 'M12 16V4m-5 5 5-5 5 5M4 16v4h16v-4',
  download: 'M12 4v12m-5-5 5 5 5-5M4 17v3h16v-3',
  file: 'M6 3h8l4 4v14H6zM14 3v5h4M9 13h6m-6 4h6',
  video: 'M3 6h13v12H3zm13 4 5-3v10l-5-3',
  people: 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8-1a2.5 2.5 0 1 0 0-5M3 19v-2a3 3 0 0 1 3-3h4a3 3 0 0 1 3 3v2m3-5h1a4 4 0 0 1 4 4v1',
  play: 'm8 5 11 7-11 7z',
  pause: 'M9 5v14m6-14v14',
  volume: 'M3 10v4h4l4 4V6l-4 4zm12-1a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10',
  mute: 'M3 10v4h4l4 4V6l-4 4zm13 0 4 4m0-4-4 4',
  fullscreen: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5',
  close: 'm6 6 12 12M18 6 6 18',
  stop: 'M6 6h12v12H6z',
  replace: 'M4 8h15m-4-4 4 4-4 4m5 4H5m4-4-4 4 4 4',
  check: 'm5 12 4 4L19 6',
};

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
