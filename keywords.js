const form = document.querySelector('form');
const submit = form.querySelector('button');
const results = document.querySelector('#similar-list');
const status = document.querySelector('#keyword-status');
const pages = document.querySelector('#keyword-pages');

function make(tag, label, className) {
  const node = document.createElement(tag);
  if (label) node.textContent = label;
  if (className) node.className = className;
  return node;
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
  const label = make('span', item.title);
  if (item.condition) label.append(make('small', item.condition, 'listing-metric'));
  label.append(make('small', item.sold == null ? 'Sales data unavailable' :
    'About ' + item.sold.toLocaleString() + ' sold', 'listing-metric'));
  link.append(label);
  if (item.price) link.append(make('strong', item.price.value + ' ' + item.price.currency));
  entry.append(link);
  return entry;
}

async function search(filters, offset = 0) {
  if (submit.disabled) return;
  submit.disabled = true;
  results.replaceChildren();
  pages.replaceChildren();
  status.textContent = 'Searching eBay…';
  try {
    const response = await fetch('/api/keywords?' + new URLSearchParams({ ...filters, offset }));
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    results.append(...data.items.map(renderItem));
    status.textContent = data.items.length ? 'Page ' + (offset / 12 + 1) + ' · ' + data.items.length + ' listings' : 'No listings found.';
    for (const [label, target, available] of [['Previous', offset - 12, offset > 0], ['Next', offset + 12, data.next]]) {
      if (!available) continue;
      const button = make('button', label);
      button.addEventListener('click', () => search(filters, target));
      pages.append(button);
    }
  } catch (error) {
    status.textContent = error.message || 'Could not search eBay.';
  } finally {
    submit.disabled = false;
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  search(Object.fromEntries(new FormData(form)));
});
