const form = document.querySelector('form');
const status = document.querySelector('#status');
const result = document.querySelector('#result');
const button = form.querySelector('button[type="submit"]');
const query = form.elements.input;
const clearQuery = document.querySelector('#clear-query');
const paste = document.querySelector('#paste-query');
const pasteStatus = document.querySelector('#paste-status');

async function pasteInto(input, feedback, success) {
  feedback.textContent = '';
  try {
    const value = (await navigator.clipboard.readText()).trim();
    if (!value) {
      feedback.textContent = 'Your clipboard is empty.';
    } else if (value.length > input.maxLength) {
      feedback.textContent = 'The clipboard text exceeds 2,048 characters.';
    } else {
      input.value = value;
      feedback.textContent = success;
    }
  } catch {
    feedback.textContent = 'Press Ctrl + V or ⌘ + V to paste into the field.';
  }
  input.focus();
}

paste.addEventListener('click', () => pasteInto(query, pasteStatus, 'Link pasted. Select Check Listing to continue.'));

query.addEventListener('input', () => { pasteStatus.textContent = ''; });

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function secureUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function money(value) {
  return value?.value != null ? value.value + ' ' + (value.currency ?? '') : '';
}

const summaryIcons = {
  price: 'M3 4h8l9 9-7 7-9-9zM7.5 8h.01',
  condition: 'M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4m-9 4v10',
  seller: 'M4 10v10h16V10M3 10l2-6h14l2 6zM9 20v-6h6v6',
};

function renderListingSummary(item) {
  const summary = element('dl', '', 'listing-summary');
  const rows = [
    [item.isBid ? 'Current bid' : 'Price', money(item.price) || 'Unavailable', 'price',
      item.shipping ? 'Shipping ' + money(item.shipping) : ''],
    ['Condition', item.condition || 'Unavailable', 'condition', ''],
    ['Seller', item.seller || 'Unavailable', 'seller',
      item.feedback == null ? '' : item.feedback + '% positive feedback'],
  ];
  for (const [label, value, icon, subtext] of rows) {
    const entry = element('div');
    const heading = element('dt');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'scout-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', summaryIcons[icon]);
    svg.append(path);
    heading.append(svg, document.createTextNode(label));
    const detail = element('dd', value);
    if (subtext) detail.append(element('small', subtext));
    entry.append(heading, detail);
    summary.append(entry);
  }
  return summary;
}

function renderMonthlySales(sales) {
  const section = element('section', '', 'product-description');
  section.append(element('h4', 'Estimated Monthly Sales'));
  if (sales?.state !== 'observed') {
    const note = sales?.state === 'unreported' ? 'eBay did not report an estimated sold total for this listing.' :
      'Sales history is temporarily unavailable.';
    section.append(element('p', note));
    return section;
  }
  section.append(element('p', 'Estimated units between observed dates (UTC). Months without enough observations have no estimate.'));
  const list = element('ul');
  const largest = Math.max(1, ...sales.months.map(row => row.units ?? 0));
  const formatMonth = new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  for (const { month, firstDate, lastDate, units } of sales.months) {
    const label = formatMonth.format(new Date(month + '-01T00:00:00Z'));
    const line = element('li');
    if (units == null) {
      const note = firstDate === lastDate ? 'Baseline recorded ' + firstDate : 'Estimated total changed during tracking';
      line.append(element('strong', label + ': '), document.createTextNode(note));
    } else {
      line.append(element('strong', label + ': ' + units + (units === 1 ? ' unit' : ' units')),
        document.createTextNode(' · ' + firstDate + ' – ' + lastDate + ' '));
      const bar = element('meter');
      bar.max = largest;
      bar.value = units;
      bar.setAttribute('aria-hidden', 'true');
      line.append(bar);
    }
    list.append(line);
  }
  section.append(list);
  return section;
}

function render(item) {
  const card = element('article', '', 'card');
  const title = item.title || 'Listing Details';
  const additional = Array.isArray(item.images) ? item.images : [];
  const images = [...new Set([item.image, ...additional].map(secureUrl).filter(Boolean))];
  if (images.length) {
    const gallery = element('div', '', 'product-gallery');
    const mainImage = element('a', '', 'product-image');
    mainImage.target = '_blank';
    mainImage.rel = 'noopener noreferrer';
    mainImage.setAttribute('aria-label', 'Open full-size product image');
    const photo = element('img');
    photo.alt = title;
    mainImage.append(photo);
    gallery.append(mainImage);
    const thumbs = element('div', '', 'product-thumbnails');
    const selectPhoto = index => {
      photo.src = images[index];
      mainImage.href = images[index];
      for (const [position, button] of [...thumbs.children].entries()) {
        button.setAttribute('aria-pressed', String(position === index));
      }
    };
    if (images.length > 1) {
      images.forEach((image, index) => {
        const thumbnail = element('button', '', 'thumbnail');
        thumbnail.type = 'button';
        thumbnail.setAttribute('aria-label', 'Show image ' + (index + 1));
        const preview = element('img');
        preview.src = image;
        preview.alt = '';
        preview.loading = 'lazy';
        thumbnail.append(preview);
        thumbnail.addEventListener('click', () => selectPhoto(index));
        thumbs.append(thumbnail);
      });
      gallery.append(thumbs);
    }
    selectPhoto(0);
    card.classList.add('has-photo');
    card.append(gallery);
  }
  const details = element('div', '', 'product-details');
  details.append(element('h3', title), renderListingSummary(item));
  if (item.groupFallback) details.append(element('p', 'Price and sales shown for one available variation.'));
  const fields = element('dl');
  const rows = [
    ['Estimated sold', soldLabel(item)],
    ['Item Number', item.id], ['Marketplace', item.market],
    ['Item Location', item.location],
  ];
  for (const [label, value] of rows) {
    if (value) fields.append(element('dt', label), element('dd', value));
  }
  details.append(fields);
  if (item.fitments) {
    const fitments = element('details', '', 'market-insight');
    const { vehicles, state } = item.fitments;
    fitments.append(element('summary', 'Compatible vehicles' + (vehicles.length ? ' (' + vehicles.length + ')' : '')));
    if (vehicles.length) {
      const list = element('ul');
      for (const vehicle of vehicles) {
        const parts = vehicle.properties.map(({ name, value }) => name + ' ' + value);
        if (vehicle.notes) parts.push(vehicle.notes);
        list.append(element('li', parts.join(' · ')));
      }
      fitments.append(list);
    } else {
      const message = state === 'unconfigured' ? 'Vehicle fitment requires a connected eBay user account.' :
        state === 'error' ? 'Could not load vehicle fitment.' : 'eBay did not return a compatibility list.';
      fitments.append(element('p', message));
    }
    details.append(fitments);
  }
  const actions = element('div', '', 'listing-actions');
  const link = secureUrl(item.link);
  if (link) {
    const visit = element('a', 'View on eBay ↗', 'visit');
    visit.href = link;
    visit.target = '_blank';
    visit.rel = 'noopener noreferrer';
    actions.append(visit);
  }
  const copy = element('button', 'Copy Listing Summary', 'copy-listing');
  copy.type = 'button';
  const copyStatus = element('p', '', 'feedback');
  copyStatus.setAttribute('role', 'status');
  const copyText = element('textarea', '', 'copy-text');
  copyText.hidden = true;
  copyText.readOnly = true;
  copyText.setAttribute('aria-label', 'Listing summary to copy');
  const summary = [
    title, money(item.price) && 'Price: ' + money(item.price),
    item.condition && 'Condition: ' + item.condition, soldLabel(item) && 'Estimated sold: ' + soldLabel(item),
    item.seller && 'Seller: ' + item.seller,
    link,
  ].filter(Boolean).join('\n');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(summary);
      if (!copyText.hidden) copy.focus();
      copyText.hidden = true;
      copyStatus.textContent = 'Listing summary copied.';
    } catch {
      copyStatus.textContent = 'Press Ctrl + C or ⌘ + C to copy the summary.';
      copyText.value = summary;
      copyText.hidden = false;
      copyText.focus();
      copyText.select();
    }
  });
  actions.append(copy);
  details.append(actions, copyStatus, copyText);
  card.append(details, renderMonthlySales(item.monthlySales));
  if (item.description) {
    const description = element('section', '', 'product-description');
    description.append(element('h4', 'Description'), element('p', item.description));
    card.append(description);
  }
  result.replaceChildren(card);
}

const historyList = document.querySelector('#history-list');
const historyEmpty = document.querySelector('#history-empty');
const historyToggle = document.querySelector('#history-toggle');
const historyClear = document.querySelector('#history-clear');
const historyStatus = document.querySelector('#history-status');
const historyClearDialog = document.querySelector('#history-clear-dialog');
const historyTitle = document.querySelector('#recent-title');
const trashIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
trashIcon.setAttribute('class', 'scout-icon');
trashIcon.setAttribute('viewBox', '0 0 24 24');
trashIcon.setAttribute('aria-hidden', 'true');
const trashPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
trashPath.setAttribute('d', 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7');
trashIcon.append(trashPath);
let showAll = false;
const historyKey = 'listing-scout.recent.v1';

function loadHistory() {
  try {
    const entries = JSON.parse(localStorage.getItem(historyKey) || '[]');
    return Array.isArray(entries) ? entries.filter(entry =>
      typeof entry?.id === 'string' && /^\d{9,15}$/.test(entry.id) &&
      typeof entry.title === 'string' && typeof entry.query === 'string'
    ).slice(0, 8) : [];
  } catch {
    return [];
  }
}

let recent = loadHistory();

function saveHistory() {
  try {
    if (recent.length) localStorage.setItem(historyKey, JSON.stringify(recent));
    else localStorage.removeItem(historyKey);
  } catch {
    // Keep the history editable in this tab when storage is blocked.
  }
}

function updateHistory() {
  historyList.replaceChildren();
  for (const [index, entry] of (showAll ? recent : recent.slice(0, 3)).entries()) {
    const row = element('li');
    const lookup = element('button', '', 'history-item');
    lookup.type = 'button';
    lookup.append(element('span', entry.title), element('small', entry.id));
    lookup.addEventListener('click', () => {
      if (button.disabled) return;
      form.elements.input.value = entry.query;
      form.requestSubmit();
    });
    const remove = element('button', '', 'history-remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Remove ' + entry.title + ' from recent searches');
    remove.title = 'Remove from recent searches';
    remove.append(trashIcon.cloneNode(true));
    remove.addEventListener('click', () => {
      recent = recent.filter(item => item.query !== entry.query);
      saveHistory();
      updateHistory();
      historyStatus.textContent = 'Removed from recent searches.';
      const buttons = historyList.querySelectorAll('.history-remove');
      (buttons[Math.min(index, buttons.length - 1)] ?? historyTitle).focus();
    });
    row.append(lookup, remove);
    historyList.append(row);
  }
  historyToggle.hidden = recent.length <= 3;
  historyToggle.setAttribute('aria-expanded', String(showAll));
  historyToggle.textContent = showAll ? 'Show fewer' : 'View all searches';
  historyEmpty.hidden = Boolean(recent.length);
  historyClear.hidden = !recent.length;
}

function remember(item, input) {
  const id = String(item.id ?? '');
  if (!/^\d{9,15}$/.test(id)) return;
  let query = id;
  if (input !== id) {
    const url = new URL(/^https?:\/\//i.test(input) ? input : 'https://' + input);
    const clean = new URL('/itm/' + id, url.origin);
    const variation = url.searchParams.get('var');
    if (variation) clean.searchParams.set('var', variation);
    query = clean.href;
  }
  recent = [{ id, query, title: item.title || id }, ...recent.filter(entry => entry.query !== query)].slice(0, 8);
  saveHistory();
  updateHistory();
}

historyToggle.addEventListener('click', () => {
  showAll = !showAll;
  updateHistory();
});
historyClear.addEventListener('click', () => {
  historyClearDialog.returnValue = '';
  historyClearDialog.showModal();
});
historyClearDialog.addEventListener('close', () => {
  if (historyClearDialog.returnValue !== 'clear') return;
  recent = [];
  showAll = false;
  saveHistory();
  updateHistory();
  historyStatus.textContent = 'Search history cleared.';
  historyTitle.focus();
});
window.addEventListener('storage', event => {
  if (event.storageArea !== localStorage || (event.key !== historyKey && event.key !== null)) return;
  recent = loadHistory();
  updateHistory();
});
updateHistory();

const similarPanel = document.querySelector('#similar-panel');
const similarList = document.querySelector('#similar-list');
const similarStatus = document.querySelector('#similar-status');
let similarRequest;
let listingRequest;

function resetLookupResults() {
  result.replaceChildren();
  similarRequest?.abort();
  similarRequest = undefined;
  similarPanel.hidden = true;
  similarList.replaceChildren();
  similarStatus.textContent = '';
  delete status.dataset.error;
  status.textContent = '';
}

clearQuery.addEventListener('click', () => {
  listingRequest?.abort();
  listingRequest = undefined;
  query.value = '';
  pasteStatus.textContent = '';
  resetLookupResults();
  result.setAttribute('aria-busy', 'false');
  button.disabled = false;
  paste.disabled = false;
  const url = new URL(location.href);
  if (url.searchParams.has('item')) {
    url.searchParams.delete('item');
    history.replaceState(history.state, '', url);
  }
  query.focus();
});

function soldLabel(item) {
  return item.sold == null ? 'Sales data unavailable' : 'About ' + item.sold.toLocaleString() + ' sold';
}

function priceBenchmark(listing, items) {
  if (!listing.price?.currency) return null;
  const values = items.filter(item => item.price?.currency === listing.price.currency &&
    (listing.conditionId && item.conditionId ? listing.conditionId === item.conditionId :
      listing.condition && listing.condition === item.condition))
    .map(item => Number(item.price.value)).filter(value => value > 0 && Number.isFinite(value)).sort((a, b) => a - b);
  if (values.length < 2) return null;
  return { median: (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2,
    count: values.length, currency: listing.price.currency };
}

function priceDelta(item, benchmark) {
  const value = Number(item.price?.value);
  if (!benchmark || item.isBid || item.price?.currency !== benchmark.currency || !(value > 0)) return '';
  const delta = value - benchmark.median;
  if (Math.abs(delta) < 0.005) return 'At market median';
  return Math.abs(delta).toFixed(2) + ' ' + benchmark.currency + ' (' +
    Math.abs(delta / benchmark.median * 100).toFixed(1) + '%) ' + (delta > 0 ? 'above' : 'below') + ' market median';
}

async function loadSimilar(input, listing) {
  if (!listing.title) return;
  const request = new AbortController();
  similarRequest = request;
  similarPanel.hidden = false;
  similarStatus.textContent = 'Finding similar listings…';
  try {
    const params = new URLSearchParams({ input, title: listing.title });
    if (listing.categoryId) params.set('category', listing.categoryId);
    const response = await fetch('/api/similar?' + params, { signal: request.signal });
    if (!response.ok) throw new Error();
    const items = await response.json();
    if (request.signal.aborted) return;
    const benchmark = priceBenchmark(listing, items);
    const details = result.querySelector('.product-details');
    const benchmarkText = benchmark ? 'Market median ' + benchmark.median.toFixed(2) + ' ' + benchmark.currency +
      ' · ' + benchmark.count + ' similar fixed-price listings with the same condition, excluding shipping.' :
      'Market median requires at least 2 similar listings with the same condition and currency.';
    const insights = element('div', '', 'market-insight');
    insights.append(element('p', benchmarkText));
    const delta = priceDelta(listing, benchmark);
    if (delta) insights.append(element('strong', delta));
    details?.append(insights);
    for (const item of items) {
      const row = element('li');
      const lookup = element('button', '', 'similar-item');
      lookup.type = 'button';
      const src = secureUrl(item.image);
      if (src) {
        const image = element('img');
        image.src = src;
        image.alt = '';
        image.loading = 'lazy';
        image.addEventListener('error', () => image.remove(), { once: true });
        lookup.append(image);
      }
      const label = element('span', item.title);
      label.append(element('small', soldLabel(item), 'listing-metric'));
      const comparable = listing.conditionId && item.conditionId ? listing.conditionId === item.conditionId :
        listing.condition && listing.condition === item.condition;
      const difference = comparable ? priceDelta(item, benchmark) : '';
      if (difference) label.append(element('small', difference, 'listing-metric'));
      lookup.append(label);
      const price = money(item.price);
      if (price) lookup.append(element('strong', price));
      lookup.addEventListener('click', () => {
        if (button.disabled) return;
        query.value = item.query;
        query.focus();
        form.requestSubmit();
      });
      row.append(lookup);
      similarList.append(row);
    }
    const reported = items.filter(item => item.sold != null);
    similarStatus.textContent = reported.length ?
      'About ' + reported.reduce((sum, item) => sum + item.sold, 0).toLocaleString() + ' sold across ' +
        reported.length + ' of ' + items.length + ' displayed listings.' :
      items.length ? 'Sales data unavailable for these similar listings.' : 'No similar listings found.';
  } catch {
    if (!request.signal.aborted) similarStatus.textContent = 'Could not load similar listings.';
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (button.disabled) return;
  const input = new FormData(form).get('input').trim();
  if (!input) {
    status.dataset.error = '';
    status.textContent = 'Enter an eBay listing URL or item number.';
    form.elements.input.focus();
    return;
  }
  const request = new AbortController();
  listingRequest = request;
  pasteStatus.textContent = '';
  paste.disabled = true;
  button.disabled = true;
  result.setAttribute('aria-busy', 'true');
  resetLookupResults();
  status.textContent = 'Loading listing from eBay…';
  try {
    const response = await fetch('/api/listing?' + new URLSearchParams({ input }), { signal: request.signal });
    const data = await response.json();
    if (request.signal.aborted) return;
    if (!response.ok) throw new Error(data.error);
    render(data);
    remember(data, input);
    void loadSimilar(input, data);
    status.textContent = '';
  } catch (error) {
    if (request.signal.aborted) return;
    status.dataset.error = '';
    status.textContent = error.message || 'Could not load the listing.';
  } finally {
    if (listingRequest === request) {
      listingRequest = undefined;
      result.setAttribute('aria-busy', 'false');
      button.disabled = false;
      paste.disabled = false;
    }
  }
});

const compareView = document.querySelector('#compare');
const lookupView = document.querySelector('#lookup-view');
const lookupNav = document.querySelector('#lookup-nav');
const compareNav = document.querySelector('#compare-nav');
const compareForm = document.querySelector('#compare-form');
const compareButton = compareForm.querySelector('button[type="submit"]');
const compareStatus = document.querySelector('#compare-status');
const compareResult = document.querySelector('#compare-result');

const comparePasteStatus = document.querySelector('#compare-paste-status');
for (const trigger of compareForm.querySelectorAll('[data-paste-for]')) {
  const input = document.getElementById(trigger.dataset.pasteFor);
  trigger.addEventListener('click', () => pasteInto(input, comparePasteStatus, 'Link or item number pasted.'));
}
const addThird = document.querySelector('#add-third');
const thirdListing = document.querySelector('#third-listing');
const thirdInput = thirdListing.querySelector('input');
addThird.addEventListener('click', () => {
  const expanded = thirdListing.hidden;
  thirdListing.hidden = !expanded;
  thirdInput.disabled = !expanded;
  addThird.setAttribute('aria-expanded', String(expanded));
  addThird.textContent = expanded ? 'Remove third listing' : '+ Add a third listing';
  if (expanded) thirdInput.focus();
});

function syncView() {
  const comparing = location.hash === '#compare';
  lookupView.hidden = comparing;
  compareView.hidden = !comparing;
  lookupNav.classList.toggle('nav-primary', !comparing);
  compareNav.classList.toggle('nav-primary', comparing);
  const active = comparing ? compareNav : lookupNav;
  const inactive = comparing ? lookupNav : compareNav;
  active.setAttribute('aria-current', 'page');
  inactive.removeAttribute('aria-current');
  if (comparing) document.querySelector('#compare-title').focus();
  else if (location.hash === '#item-query') query.focus();
  else if (location.hash === '#recent-title') document.querySelector('#recent-title').focus();
}

window.addEventListener('hashchange', syncView);
syncView();

function compareTable(entries) {
  const scroll = element('div', '', 'compare-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', 'Listing comparison table');
  const table = element('table', '', 'compare-table');
  const head = table.createTHead().insertRow();
  const label = element('th', 'Details');
  label.scope = 'col';
  head.append(label);
  entries.forEach(({ item, error, index }) => {
    const cell = element('th');
    cell.scope = 'col';
    const image = secureUrl(item?.image);
    if (image) {
      const photo = element('img');
      photo.src = image;
      photo.alt = '';
      photo.loading = 'lazy';
      photo.addEventListener('error', () => photo.remove(), { once: true });
      cell.append(photo);
    }
    cell.append(element('span', item?.title || 'Listing ' + index));
    if (error) cell.append(element('small', error, 'compare-error'));
    head.append(cell);
  });
  const body = table.createTBody();
  const rows = [
    ['Price', item => money(item.price)],
    ['Shipping shown by eBay', item => money(item.shipping)],
    ['Condition', item => item.condition],
    ['Seller', item => item.seller],
    ['Seller Feedback', item => item.feedback == null ? '' : item.feedback + '%'],
    ['Marketplace', item => item.market],
  ];
  for (const [heading, value] of rows) {
    const row = body.insertRow();
    const title = element('th', heading);
    title.scope = 'row';
    row.append(title);
    for (const { item } of entries) {
      row.insertCell().textContent = (item && value(item)) || '—';
    }
  }
  const links = body.insertRow();
  const linkLabel = element('th', 'Listing Page');
  linkLabel.scope = 'row';
  links.append(linkLabel);
  for (const { item } of entries) {
    const cell = links.insertCell();
    const url = secureUrl(item?.link);
    if (!url) {
      cell.textContent = '—';
      continue;
    }
    const visit = element('a', 'View on eBay ↗');
    visit.href = url;
    visit.target = '_blank';
    visit.rel = 'noopener noreferrer';
    cell.append(visit);
  }
  scroll.append(table);
  return scroll;
}

async function fetchCompareItem(input, index) {
  try {
    const response = await fetch('/api/listing?' + new URLSearchParams({ input }));
    const item = await response.json();
    if (!response.ok) throw new Error(item.error || 'Could not load the listing.');
    return { item, index };
  } catch (error) {
    return { error: error.message, index };
  }
}

compareForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (compareButton.disabled) return;
  const inputs = new FormData(compareForm).getAll('listing').map(value => value.trim()).filter(Boolean);
  compareResult.replaceChildren();
  if (inputs.length < 2 || new Set(inputs).size !== inputs.length) {
    compareStatus.textContent = 'Enter at least two distinct listings.';
    return;
  }
  compareButton.disabled = true;
  compareResult.setAttribute('aria-busy', 'true');
  compareStatus.textContent = 'Loading listings…';
  try {
    const entries = await Promise.all(inputs.map((input, index) => fetchCompareItem(input, index + 1)));
    compareResult.append(compareTable(entries));
    const loaded = entries.filter(entry => entry.item).length;
    compareStatus.textContent = 'Loaded ' + loaded + ' of ' + entries.length + ' listings';
  } finally {
    compareResult.setAttribute('aria-busy', 'false');
    compareButton.disabled = false;
  }
});

const selectedListing = new URLSearchParams(location.search).get('item');
if (selectedListing && selectedListing.length <= query.maxLength && location.hash !== '#compare') {
  query.value = selectedListing;
  form.requestSubmit();
}
