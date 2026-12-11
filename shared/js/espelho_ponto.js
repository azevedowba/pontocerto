import {
  formatMinutesToHM,
  formatMinutesToTime,
  parseMinutes,
  calculateSummary,
  getPontoFieldIssues
} from './time_core.js';
import {
  saveHistoryItem,
  findHistoryItem,
  getHistoryData
} from '../../extension/popup/app_logic.js';

let preview = [];
let getWorkProfile = () => null;
let renderHistoryTable = () => {};
let showToast = message => console.log(message);

function timeToMinutes(value) {
  const digits = String(value).replace(/\D/g, '');
  if (!digits) return null;
  const padded = digits.length === 3 ? `0${digits}` : digits.padStart(4, '0');
  const hours = Number(padded.slice(0, 2));
  const minutes = Number(padded.slice(2, 4));
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function minutesToTime(minutes) {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

function dateForDay(day, startDate, endDate) {
  const start = new Date(startDate.getTime());
  const end = new Date(endDate.getTime());
  for (let date = new Date(start); date <= end; date.setDate(date.getDate() + 1)) {
    if (date.getDate() === day) {
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const dateDay = String(date.getDate()).padStart(2, '0');
      return `${year}-${month}-${dateDay}`;
    }
  }
  return null;
}

function parsePeriodText(text) {
  const periodRegex = /PERIODO\s+DE:\s*(\d{2}\/\d{2}\/\d{4})\s+ATE\s+(\d{2}\/\d{2}\/\d{4})/gi;
  const periods = [...text.matchAll(periodRegex)];
  const rows = [];

  periods.forEach((match, periodIndex) => {
    const startParts = match[1].split('/').map(Number);
    const endParts = match[2].split('/').map(Number);
    const startDate = new Date(startParts[2], startParts[1] - 1, startParts[0]);
    const endDate = new Date(endParts[2], endParts[1] - 1, endParts[0]);
    const segmentStart = match.index + match[0].length;
    const segmentEnd = periods[periodIndex + 1]?.index ?? text.length;
    const segment = text.slice(segmentStart, segmentEnd);

    segment.split(/\r?\n/).forEach(rawLine => {
      const line = rawLine.trim();
      const dayMatch = line.match(/^\s*(\d{1,2})\b/);
      if (!dayMatch) return;

      const day = Number(dayMatch[1]);
      const date = dateForDay(day, startDate, endDate);
      if (!date) return;

      const rest = line.replace(/^\s*\d{1,2}\b\s*/, '').trim();
      const upperRest = rest.toUpperCase();
      if (/^(FER|SAB|DOM|DIS\b|FOLGA|FÉRIAS)/i.test(upperRest)) {
        rows.push({ date, type: 'excluded', reason: rest || 'Dia não trabalhado' });
        return;
      }

      const numericValues = [...rest.matchAll(/\b\d{3,4}\b/g)]
        .map(valueMatch => timeToMinutes(valueMatch[0]))
        .filter(value => value !== null);

      if (numericValues.length < 4) {
        rows.push({ date, type: 'incomplete', reason: 'Marcações incompletas', values: numericValues });
        return;
      }

      const extras = {};
      for (let index = 0; index < 4; index++) {
        const pairStart = 4 + index * 2;
        extras[`Ex${index + 1}E`] = numericValues[pairStart] != null
          ? minutesToTime(numericValues[pairStart])
          : '';
        extras[`Ex${index + 1}S`] = numericValues[pairStart + 1] != null
          ? minutesToTime(numericValues[pairStart + 1])
          : '';
      }

      const entry1 = minutesToTime(numericValues[0]);
      const exit1 = minutesToTime(numericValues[1]);
      const entry2 = minutesToTime(numericValues[2]);
      const exit2 = minutesToTime(numericValues[3]);
      const lunchMinutes = parseMinutes(entry2) !== null && parseMinutes(exit1) !== null
        ? parseMinutes(entry2) - parseMinutes(exit1)
        : null;

      rows.push({
        date,
        type: 'complete',
        entry1,
        exit1,
        entry2,
        exit2,
        lunchMinutes,
        ...extras
      });
    });
  });

  const unique = new Map();
  rows.forEach(row => unique.set(row.date, row));
  return [...unique.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function evaluateSuggestion(row) {
  if (row.type !== 'complete') return row;

  const workProfile = getWorkProfile();
  if (!workProfile) return { ...row, eligible: false, reason: 'Perfil de jornada não disponível.' };

  const original = {
    entry1: row.entry1,
    exit1: row.exit1,
    entry2: row.entry2,
    exit2: row.exit2
  };

  const fields = [
    { key: 'entry1', direction: 1 },
    { key: 'exit1', direction: -1 },
    { key: 'entry2', direction: 1 },
    { key: 'exit2', direction: -1 }
  ];

  const originalSummary = calculateSummary({ ...original, workProfile });
  const originalExcess = Math.max(0, originalSummary.workedMinutes - workProfile.targetMinutes);
  const candidates = Array.from({ length: 91 }, (_, index) => index + 30)
    .sort((a, b) => Math.abs(a - originalExcess) - Math.abs(b - originalExcess) || a - b);

  for (const compensation of candidates) {
    for (const field of fields) {
      const originalMinutes = parseMinutes(original[field.key]);
      if (!Number.isInteger(originalMinutes)) continue;

      const adjustedMinutes = originalMinutes + field.direction * compensation;
      if (adjustedMinutes < 0 || adjustedMinutes > 1439) continue;

      const adjustedTime = minutesToTime(adjustedMinutes);
      const adjusted = { ...original, [field.key]: adjustedTime };
      const summary = calculateSummary({ ...adjusted, workProfile });
      const issues = getPontoFieldIssues({ ...adjusted, workProfile });
      const hasIssue = Object.values(issues).some(messages => messages.length > 0);

      if (summary.validation.valid && summary.compliance.isConforme && !hasIssue) {
        return {
          ...row,
          original,
          suggestedField: field.key,
          suggestedTime: adjustedTime,
          suggestedMinutes: compensation,
          eligible: true,
          reason: 'Conforme com todas as regras configuradas'
        };
      }
    }
  }

  return {
    ...row,
    suggestedField: '',
    suggestedTime: '',
    suggestedMinutes: 0,
    eligible: false,
    reason: 'Nenhum ajuste nas quatro batidas preserva todas as regras configuradas.'
  };
}

function recalculateCompactRow(index) {
  const row = preview[index];
  if (!row || row.type !== 'complete') return;

  const workProfile = getWorkProfile();
  if (!workProfile) return;

  const inputs = document.querySelectorAll(`[data-procergs-index="${index}"][data-procergs-field]`);
  inputs.forEach(input => {
    if (input.dataset.procergsField) row[input.dataset.procergsField] = input.value;
  });

  row.lunchMinutes = parseMinutes(row.entry2) !== null && parseMinutes(row.exit1) !== null
    ? parseMinutes(row.entry2) - parseMinutes(row.exit1)
    : null;

  const summary = calculateSummary({
    entry1: row.entry1,
    exit1: row.exit1,
    entry2: row.entry2,
    exit2: row.exit2,
    workProfile
  });
  const issues = getPontoFieldIssues({
    entry1: row.entry1,
    exit1: row.exit1,
    entry2: row.entry2,
    exit2: row.exit2,
    workProfile
  });
  const hasIssue = Object.values(issues).some(messages => messages.length > 0);

  row.eligible = summary.validation.valid && summary.compliance.isConforme && !hasIssue;
  row.reason = row.eligible
    ? 'Conforme com todas as regras configuradas'
    : 'Ajuste fora das regras configuradas.';

  renderPreview();
}

function toggleAllDays(checked) {
  preview.forEach((row, index) => {
    if (row.eligible) {
      const checkbox = document.querySelector(`[data-procergs-index="${index}"]`);
      if (checkbox) checkbox.checked = checked;
    }
  });
}

function updateExtra(index, key, value) {
  const row = preview[index];
  if (!row) return;
  row[key] = value;
  renderPreview();
}

function clearImport() {
  document.getElementById('procergs-import-text').value = '';
  preview = [];
  document.getElementById('procergs-import-summary').classList.add('hidden');
  document.getElementById('procergs-import-preview').classList.add('hidden');
  document.getElementById('procergs-import-actions').classList.add('hidden');
}

function analyzeImport() {
  const text = document.getElementById('procergs-import-text').value;
  if (!text.trim()) {
    showToast('Cole o conteúdo da consulta do cartão ponto.');
    return;
  }

  const parsed = parsePeriodText(text);
  if (!parsed.length) {
    showToast('Não foi possível reconhecer períodos ou linhas da PROCERGS.');
    return;
  }

  preview = parsed.map(row => evaluateSuggestion(row));
  renderPreview();
}

function renderPreview() {
  const summary = document.getElementById('procergs-import-summary');
  const previewElement = document.getElementById('procergs-import-preview');
  const actions = document.getElementById('procergs-import-actions');
  if (!preview.length) return;

  const complete = preview.filter(row => row.type === 'complete').length;
  const eligible = preview.filter(row => row.eligible).length;
  summary.classList.remove('hidden');
  summary.innerHTML = `<div class="flex flex-wrap gap-3 text-xs"><span class="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-300">Linhas: <strong class="text-white">${preview.length}</strong></span><span class="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-300">Dias completos: <strong class="text-white">${complete}</strong></span><span class="px-2.5 py-1 rounded-lg bg-emerald-950/30 border border-emerald-800 text-emerald-300">Aptos: <strong>${eligible}</strong></span></div>`;

  previewElement.classList.remove('hidden');
  previewElement.innerHTML = `<table class="w-full min-w-[1180px] text-left text-[11px]"><thead class="bg-slate-900/80 text-slate-400 uppercase font-semibold"><tr>
    <th class="p-2 rounded-l-xl"><input type="checkbox" id="procergs-check-all" onchange="EspelhoPonto.toggleAllDays(this.checked)" aria-label="Selecionar todos os dias aptos"></th>
    <th class="p-2">Dia</th><th class="p-2">Descrição</th>
    <th class="p-2">e1</th><th class="p-2">s1</th><th class="p-2">Ha</th><th class="p-2">e2</th><th class="p-2">s2</th><th class="p-2">hs</th>
    <th class="p-2">Ex1E</th><th class="p-2">Ex1S</th><th class="p-2">Ex2E</th><th class="p-2">Ex2S</th>
    <th class="p-2">Ex3E</th><th class="p-2">Ex3S</th><th class="p-2">Ex4E</th><th class="p-2">Ex4S</th>
    <th class="p-2">TH</th><th class="p-2 rounded-r-xl">Situação</th>
  </tr></thead><tbody class="divide-y divide-slate-700/50 text-slate-200">${preview.map((row, index) => {
    const dayNumber = row.date ? row.date.slice(-2) : '—';
    const description = row.type !== 'complete' ? (row.reason || '—') : '—';

    if (row.type !== 'complete') {
      return `<tr class="text-slate-500"><td class="p-2"><input type="checkbox" disabled></td><td class="p-2 font-medium text-slate-300">${dayNumber}</td><td class="p-2">${description}</td>${'<td class="p-2">—</td>'.repeat(16)}<td class="p-2 text-slate-400">${row.reason || 'Não utilizável'}</td></tr>`;
    }

    const workProfile = getWorkProfile();
    const statusClass = row.eligible ? 'text-emerald-300' : 'text-amber-300';
    const lunchText = Number.isFinite(row.lunchMinutes) ? formatMinutesToHM(row.lunchMinutes) : '—';
    const summaryForRow = workProfile ? calculateSummary({ entry1: row.entry1, exit1: row.exit1, entry2: row.entry2, exit2: row.exit2, workProfile }) : null;

    let extraWorkedMinutes = 0;
    for (let extraIndex = 1; extraIndex <= 4; extraIndex++) {
      const extraEntry = parseMinutes(row[`Ex${extraIndex}E`] || '');
      const extraExit = parseMinutes(row[`Ex${extraIndex}S`] || '');
      if (extraEntry !== null && extraExit !== null && extraExit > extraEntry) extraWorkedMinutes += extraExit - extraEntry;
    }

    const totalMinutes = (summaryForRow?.workedMinutes || 0) + extraWorkedMinutes;
    const totalText = formatMinutesToHM(totalMinutes);
    const hsText = summaryForRow?.targetExit?.label || '—';
    const adjustedField = row.suggestedField || 'entry1';

    const compactField = (field, value) => {
      const isSuggested = row.eligible && field === adjustedField;
      return `<input type="time" data-procergs-field="${field}" data-procergs-index="${index}" value="${value || ''}" onchange="EspelhoPonto.recalculateCompactRow(${index})" class="w-20 ${isSuggested ? 'bg-sky-950/50 border-sky-700 text-sky-200' : 'bg-slate-900 border-slate-700 text-slate-200'} border rounded-lg px-1 py-1 text-[11px]">`;
    };

    const extraCell = key => `<input type="time" value="${row[key] || ''}" onchange="EspelhoPonto.updateExtra(${index}, '${key}', this.value)" class="w-20 bg-slate-900 border border-slate-700 rounded-lg px-1 py-1 text-[11px] text-slate-200" data-extra-key="${key}" aria-label="${key}">`;

    return `<tr class="hover:bg-slate-800/30"><td class="p-2"><input type="checkbox" data-procergs-index="${index}" ${row.eligible ? 'checked' : 'disabled'}></td>
      <td class="p-2 font-medium text-white">${dayNumber}</td><td class="p-2">—</td>
      <td class="p-2">${compactField('entry1', row.entry1)}</td><td class="p-2">${compactField('exit1', row.exit1)}</td><td class="p-2 text-slate-300">${lunchText}</td>
      <td class="p-2">${compactField('entry2', row.entry2)}</td><td class="p-2">${compactField('exit2', row.exit2)}</td>
      <td class="p-2 text-sky-300">${hsText}</td>
      <td class="p-2">${extraCell('Ex1E')}</td><td class="p-2">${extraCell('Ex1S')}</td>
      <td class="p-2">${extraCell('Ex2E')}</td><td class="p-2">${extraCell('Ex2S')}</td>
      <td class="p-2">${extraCell('Ex3E')}</td><td class="p-2">${extraCell('Ex3S')}</td>
      <td class="p-2">${extraCell('Ex4E')}</td><td class="p-2">${extraCell('Ex4S')}</td>
      <td class="p-2 font-semibold text-white">${totalText}</td>
      <td class="p-2 ${statusClass}">${row.eligible ? `Apto · ${formatMinutesToHM(row.suggestedMinutes)}` : (row.reason || 'Não apto')}</td>
    </tr>`;
  }).join('')}</tbody></table>`;

  actions.classList.remove('hidden');
}

function saveImportedDays() {
  const code = document.getElementById('import-allowance-code').value.trim();
  if (!code) {
    showToast('Informe o código de abono.');
    return;
  }

  let imported = 0;
  let skipped = 0;

  preview.forEach((row, index) => {
    if (!row.eligible || row.type !== 'complete') return;
    const checkbox = document.querySelector(`[data-procergs-index="${index}"]`);
    if (!checkbox?.checked) return;
    if (findHistoryItem(row.date)) {
      skipped++;
      return;
    }

    const adjustedRecord = {
      entry1: row.entry1,
      exit1: row.exit1,
      entry2: row.entry2,
      exit2: row.exit2
    };

    const field = row.suggestedField || '';
    const adjustedTime = row.suggestedTime || row[field] || '';
    const originalTime = row.original?.[field] || row[field] || '';
    const compensation = row.suggestedMinutes || 0;
    const extras = {};

    for (let extraIndex = 1; extraIndex <= 4; extraIndex++) {
      extras[`Ex${extraIndex}E`] = row[`Ex${extraIndex}E`] || '';
      extras[`Ex${extraIndex}S`] = row[`Ex${extraIndex}S`] || '';
    }

    const workProfile = getWorkProfile();
    const result = saveHistoryItem({ date: row.date, ...adjustedRecord, workProfile });

    if (result.valid) {
      result.item.allowance = {
        code,
        description: `Abono importado da PROCERGS — código ${code}`,
        minutes: compensation,
        field,
        originalTime,
        adjustedTime,
        extras,
        source: 'PROCERGS'
      };
      imported++;
    } else {
      showToast(result.message);
    }
  });

  localStorage.setItem('ponto_history', JSON.stringify(getHistoryData()));
  if (imported > 0) {
    renderHistoryTable();
    showToast(`Importados com sucesso: ${imported} dia(s).`);
  }
  if (skipped > 0) showToast(`Dias já existentes no histórico foram pulados: ${skipped}`);
}

export function initEspelhoPonto(options) {
  getWorkProfile = options.getWorkProfile;
  renderHistoryTable = options.renderHistoryTable;
  showToast = options.showToast;

  window.EspelhoPonto = {
    analyzeImport,
    clearImport,
    recalculateCompactRow,
    updateExtra,
    toggleAllDays,
    saveImportedDays
  };
}
