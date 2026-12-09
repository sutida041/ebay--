const form = document.querySelector('form');
const submit = form.querySelector('button');
const results = document.querySelector('#similar-list');
const heading = document.querySelector('#keyword-results');
const status = document.querySelector('#keyword-status');
const pages = document.querySelector('#keyword-pages');

function make(tag, label, className) {
  const node = document.createElement(tag);
  if (label) node.textContent = label;
  if (className) node.className = className;
  return node;
}

function icon(pathData) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('class', 'ui-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', pathData);
  svg.append(path);
  return svg;
}

function renderItem(item) {
  const entry = make('li');
  const link = make('a', '', 'similar-item');
  link.href = '/search?' + new URLSearchParams({ item: item.query });
  if (item.image?.startsWith('https://')) {
    const image = make('img');
    image.src = item.image;
    image.alt = '';
    image.loading = 'lazy';
    link.append(image);
  }
  link.append(make('h3', item.title, 'keyword-item-title'));
  if (item.condition) {
    const condition = make('span', item.condition, 'listing-metric');
    condition.prepend(icon('M3 3h8l10 10-8 8L3 11z M7 7h.01'));
    link.append(condition);
  }
  if (item.price) link.append(make('strong', item.price.value + ' ' + item.price.currency));
  const action = make('span', 'View listing details', 'listing-metric keyword-action');
  action.append(icon('M5 12h14m-6-6 6 6-6 6'));
  link.append(action);
  entry.append(link);
  return entry;
}

async function search(filters, offset = 0) {
  if (submit.disabled) return;
  submit.disabled = true;
  const fromPagination = pages.contains(document.activeElement);
  if (!offset && !fromPagination) {
    results.replaceChildren();
    pages.replaceChildren();
  }
  delete status.dataset.state;
  results.setAttribute('aria-busy', 'true');
  status.textContent = 'Searching eBay…';
  try {
    const response = await fetch('/api/keywords?' + new URLSearchParams({ ...filters, offset }));
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    results.replaceChildren();
    pages.replaceChildren();
    results.append(...data.items.map(renderItem));
    status.textContent = data.items.length ? 'Page ' + (offset / 12 + 1) + ' · ' + data.items.length + ' listings' : 'No listings found. Try a different keyword or marketplace.';
    for (const [label, target, available] of [['Previous', offset - 12, offset > 0], ['Next', offset + 12, data.next]]) {
      if (!available) continue;
      const button = make('button', label);
      button.prepend(icon(label === 'Previous' ? 'm14 6-6 6 6 6' : 'm10 6 6 6-6 6'));
      button.addEventListener('click', () => search(filters, target));
      pages.append(button);
    }
    if (fromPagination) heading.focus();
  } catch (error) {
    status.dataset.state = 'error';
    status.textContent = error.message || 'Could not search eBay.';
  } finally {
    results.setAttribute('aria-busy', 'false');
    submit.disabled = false;
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  search(Object.fromEntries(new FormData(form)));
});
