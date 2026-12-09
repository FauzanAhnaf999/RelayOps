const $ = (selector) => document.querySelector(selector);
const statusBox = $('#appStatus');
let orders = [];
let selectedOrderId = null;
let retryIncidentId = null;
let retryTrigger = null;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

async function api(path, options = {}) {
  const correlationId = `relayops-${crypto.randomUUID()}`;
  const response = await fetch(path, {
    ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), 'x-correlation-id': correlationId, ...options.headers },
  });
  let payload;
  try { payload = await response.json(); } catch { payload = {}; }
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return { ...payload, requestCorrelationId: response.headers.get('x-correlation-id') || correlationId };
}

function formatAmount(amountMinor, currency) {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(amountMinor / 100);
}

function labelStatus(value) {
  return String(value || 'UNKNOWN').toLowerCase().replaceAll('_', ' ');
}

function setMessage(message, tone = 'info') {
  statusBox.textContent = message;
  statusBox.dataset.tone = tone;
  statusBox.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
}

function renderOrders() {
  const query = $('#search').value.trim().toLowerCase();
  const filtered = orders.filter((order) => `${order.id} ${order.accountName} ${order.correlationId}`.toLowerCase().includes(query));
  const body = $('#orderRows');
  body.replaceChildren();
  if (!filtered.length) {
    const row = element('tr');
    const cell = element('td', 'empty-cell', orders.length ? 'No orders match this search.' : 'No orders are available from the local service.');
    cell.colSpan = 6;
    row.append(cell);
    body.append(row);
    $('#orderResults').textContent = orders.length ? 'No orders match this search.' : 'No orders are available.';
    return;
  }
  for (const order of filtered) {
    const row = element('tr', selectedOrderId === order.id ? 'selected-row' : '');
    const nameCell = element('td');
    const name = element('button', 'table-link', order.id);
    name.type = 'button'; name.dataset.inspect = order.id;
    nameCell.append(name, element('small', '', order.incidentId ? `Incident ${order.incidentId}` : 'Synthetic CRM order'));
    row.append(nameCell, element('td', '', order.accountName), element('td', '', formatAmount(order.amountMinor, order.currency)));
    const status = element('td');
    status.append(element('span', `status ${order.status === 'COMPLETED' ? 'completed' : order.status === 'NEEDS_ATTENTION' ? 'attention' : 'processing'}`, labelStatus(order.status)));
    row.append(status, element('td', 'correlation-cell', order.correlationId));
    const actionCell = element('td');
    const inspect = element('button', 'button outline compact', 'Inspect');
    inspect.type = 'button'; inspect.dataset.inspect = order.id;
    actionCell.append(inspect); row.append(actionCell);
    body.append(row);
  }
  $('#orderResults').textContent = `${filtered.length} ${filtered.length === 1 ? 'order' : 'orders'} shown${query ? ` for search ${query}` : ''}.`;
}

function renderIncidents() {
  const incidents = orders.filter((order) => order.status === 'NEEDS_ATTENTION');
  $('#incidentCount').textContent = String(incidents.length);
  const list = $('#incidentList'); list.replaceChildren();
  if (!incidents.length) { list.append(element('p', 'muted', 'No active incidents.')); return; }
  for (const order of incidents) {
    const card = element('article', `incident-card ${order.reconciliationRequired ? 'high' : 'medium'}`);
    const main = element('div', 'incident-main');
    const title = order.reconciliationRequired ? 'Invoice outcome needs reconciliation' : `${order.failedStep || 'Workflow'} needs attention`;
    main.append(element('strong', 'incident-heading', title));
    main.append(element('p', '', `${order.id} · ${order.accountName} · ${formatAmount(order.amountMinor, order.currency)}`));
    main.append(element('code', 'correlation-cell', order.correlationId));
    const actions = element('div', 'incident-action');
    const inspect = element('button', 'button outline compact', 'Inspect'); inspect.type = 'button'; inspect.dataset.inspect = order.id; actions.append(inspect);
    if (order.reconciliationRequired) {
      const reconcile = element('button', 'button secondary compact', 'Reconcile'); reconcile.type = 'button'; reconcile.dataset.reconcile = order.incidentId; actions.append(reconcile);
    } else {
      const retry = element('button', 'button retry compact', 'Request retry'); retry.type = 'button'; retry.dataset.retry = order.incidentId; actions.append(retry);
    }
    card.append(main, actions); list.append(card);
  }
}

function renderMetrics(session) {
  $('#orderCount').textContent = String(orders.length);
  $('#attentionCount').textContent = String(orders.filter((order) => order.status === 'NEEDS_ATTENTION').length);
  $('#completedCount').textContent = String(orders.filter((order) => order.status === 'COMPLETED').length);
  $('#actorName').textContent = session.actor.id;
  $('#roleValue').textContent = session.actor.roles.includes('incident.retry') ? 'Retry permitted' : 'Read only';
}

async function showOrder(orderId) {
  selectedOrderId = orderId; renderOrders();
  $('#timeline').replaceChildren(element('p', 'muted', 'Loading order detail…'));
  try {
    const detail = await api(`/api/orders/${encodeURIComponent(orderId)}`);
    $('#historySubtitle').textContent = `${detail.id} · correlation ${detail.correlationId} · request ${detail.requestCorrelationId}`;
    const timeline = $('#timeline'); timeline.replaceChildren();
    if (!detail.timeline.length) timeline.append(element('p', 'muted', 'No workflow transitions recorded yet.'));
    for (const entry of detail.timeline) {
      const item = element('div', 'activity-item');
      item.append(element('span', 'activity-icon info', '•'));
      const content = element('div');
      content.append(element('strong', '', entry.action.replaceAll('.', ' ')));
      content.append(element('p', '', `${entry.fromStatus || 'NEW'} → ${entry.toStatus}${entry.reason ? ` · ${entry.reason}` : ''}`));
      content.append(element('small', '', `${entry.actor} · ${new Date(entry.occurredAt).toLocaleString()}`));
      item.append(content); timeline.append(item);
    }
    if (detail.triage) {
      const advice = element('section', 'triage-advice');
      advice.append(element('strong', '', `OpsLens · ${detail.triage.status.replaceAll('_', ' ')}`));
      advice.append(element('p', '', detail.triage.summary));
      for (const evidence of detail.triage.evidence) advice.append(element('small', '', `Runbook: ${evidence.title} (${evidence.sourceId})`));
      timeline.append(advice);
    }
  } catch (error) {
    $('#timeline').replaceChildren(element('p', 'error-text', error.message));
  }
}

async function refresh() {
  $('#refresh').disabled = true;
  $('.main').setAttribute('aria-busy', 'true');
  setMessage('Loading orders and operator session…');
  try {
    const [data, session] = await Promise.all([api('/api/orders'), api('/api/session')]);
    orders = data.orders;
    renderMetrics(session); renderOrders(); renderIncidents();
    const activeOrder = selectedOrderId && orders.some((item) => item.id === selectedOrderId) ? selectedOrderId : orders[0]?.id;
    if (activeOrder) await showOrder(activeOrder);
    setMessage(`Connected to the local synthetic service. Request correlation ${data.requestCorrelationId}. Workflow state is stored by the local service.`, 'success');
  } catch (error) {
    setMessage(`Service unavailable: ${error.message}`, 'error');
    const row = element('tr'); const cell = element('td', 'empty-cell', 'Start the local service and refresh.'); cell.colSpan = 6; row.append(cell);
    $('#orderRows').replaceChildren(row);
    $('#incidentList').replaceChildren(element('p', 'error-text', 'Could not load incident state.'));
  } finally {
    $('#refresh').disabled = false;
    $('.main').setAttribute('aria-busy', 'false');
  }
}

function openRetry(incident, trigger) {
  retryIncidentId = incident;
  retryTrigger = trigger;
  $('#retryReason').value = '';
  $('#retryApproval').checked = false;
  $('#retryError').hidden = true;
  $('#retryError').textContent = '';
  $('#retryContext').textContent = `This request is checked by the local service as ${$('#actorName').textContent}. The service rechecks the workflow before submission and records an audit event.`;
  $('#retryDialog').showModal();
  $('#retryReason').focus();
}

$('#retryDialog').addEventListener('close', () => {
  if (retryTrigger?.isConnected) retryTrigger.focus();
  retryTrigger = null;
});

document.addEventListener('click', async (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.inspect) await showOrder(button.dataset.inspect);
  if (button.dataset.retry) openRetry(button.dataset.retry, button);
  if (button.dataset.reconcile) {
    button.disabled = true;
    try {
      const result = await api(`/api/incidents/${encodeURIComponent(button.dataset.reconcile)}/reconcile`, { method: 'POST' });
      setMessage(`Reconciliation completed: ${result.outcome}. Review the current state before retrying.`, 'success');
      await refresh();
    } catch (error) { setMessage(`Reconciliation failed: ${error.message}`, 'error'); button.disabled = false; }
  }
});

$('#retryForm').addEventListener('submit', async (event) => {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  const submit = $('#confirmRetry'); submit.disabled = true;
  try {
    const result = await api(`/api/incidents/${encodeURIComponent(retryIncidentId)}/retry`, {
      method: 'POST', body: JSON.stringify({ requestId: `relayops-${crypto.randomUUID()}`, reason: $('#retryReason').value, approved: $('#retryApproval').checked }),
    });
    $('#retryDialog').close();
    retryTrigger = null;
    setMessage(`Retry ${result.status}. Request ${result.requestId}. Refreshing authoritative workflow state…`, 'success');
    await refresh();
    if (result.order?.id) await showOrder(result.order.id);
    $('#refresh').focus();
  } catch (error) {
    const errorMessage = `Retry was not completed: ${error.message}`;
    $('#retryError').textContent = errorMessage;
    $('#retryError').hidden = false;
    $('#retryError').focus();
    setMessage(errorMessage, 'error');
  }
  finally { submit.disabled = false; }
});

$('#refresh').addEventListener('click', refresh);
$('#search').addEventListener('input', renderOrders);
refresh();
