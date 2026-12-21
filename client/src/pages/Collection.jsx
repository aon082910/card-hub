import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { useLanguage } from '../i18n.jsx';

function loadSavedViews() {
  try { return JSON.parse(localStorage.getItem('card-hub-views') || '[]'); } catch { return []; }
}
function persistSavedViews(views) {
  try { localStorage.setItem('card-hub-views', JSON.stringify(views)); } catch { /* ignore */ }
}

function loadViewMode() {
  try { return localStorage.getItem('card-hub-view-mode') === 'list' ? 'list' : 'grid'; } catch { return 'grid'; }
}
const money = (n) => `$${Number(n).toFixed(2)}`;
const SORTS = [
  ['updated_at:desc', 'sort_updated'],
  ['current_value:desc', 'sort_value_desc'],
  ['current_value:asc', 'sort_value_asc'],
  ['player_or_character:asc', 'sort_name'],
  ['year:desc', 'sort_year'],
];

export default function Collection() {
  const { t } = useLanguage();
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [searchParams] = useSearchParams();
  const [q, setQ] = useState(searchParams.get('q') || '');
  const [category, setCategory] = useState(searchParams.get('category') || '');
  const [status, setStatus] = useState('');
  const [sort, setSort] = useState('updated_at');
  const [dir, setDir] = useState('desc');
  const [selected, setSelected] = useState(new Set());
  const [views, setViews] = useState(loadSavedViews);
  const [bulkTag, setBulkTag] = useState('');
  const [shareUrl, setShareUrl] = useState(null);
  const [view, setViewState] = useState(loadViewMode);

  // The search box in the header lands here with ?q= and ?category=.
  useEffect(() => {
    if (searchParams.has('q') || searchParams.has('category')) {
      setQ(searchParams.get('q') || '');
      setCategory(searchParams.get('category') || '');
      setStatus('');
    }
  }, [searchParams]);

  function setView(v) {
    setViewState(v);
    try { localStorage.setItem('card-hub-view-mode', v); } catch { /* ignore */ }
  }

  function load() {
    const params = { sort, dir };
    if (q) params.q = q;
    if (category) params.category = category;
    if (status) params.status = status;
    api.listCards(params).then((res) => {
      setRows(res.rows);
      setTotal(res.total);
      setSelected(new Set());
    });
  }

  useEffect(load, [q, category, status, sort, dir]);

  function toggleSort(col) {
    if (sort === col) setDir(dir === 'asc' ? 'desc' : 'asc');
    else { setSort(col); setDir('asc'); }
  }

  function toggleSelect(id) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelected(next);
  }

  function toggleSelectAll() {
    setSelected(selected.size === rows.length ? new Set() : new Set(rows.map((r) => r.id)));
  }

  async function runBulk(action, value) {
    if (selected.size === 0) return;
    if (action === 'delete' && !confirm(`Delete ${selected.size} card(s) permanently?`)) return;
    await api.bulkAction([...selected], action, value);
    load();
  }

  function saveCurrentView() {
    const name = prompt('Name this view:');
    if (!name) return;
    const next = [...views.filter((v) => v.name !== name), { name, q, category, status, sort, dir }];
    setViews(next);
    persistSavedViews(next);
  }

  function applyView(v) {
    setQ(v.q || ''); setCategory(v.category || ''); setStatus(v.status || ''); setSort(v.sort || 'updated_at'); setDir(v.dir || 'desc');
  }

  function deleteView(name) {
    const next = views.filter((v) => v.name !== name);
    setViews(next);
    persistSavedViews(next);
  }

  async function shareSelected() {
    if (selected.size === 0) return;
    const link = await api.createShareLink({ label: `${selected.size} shared card(s)`, kind: 'selection', card_ids: [...selected] });
    setShareUrl(`${window.location.origin}/share/${link.token}`);
  }

  async function shareCollection() {
    const link = await api.createShareLink({ label: 'My Collection', kind: 'collection' });
    setShareUrl(`${window.location.origin}/share/${link.token}`);
  }

  const sortIndicator = (col) => (sort === col ? (dir === 'asc' ? ' ▲' : ' ▼') : '');

  return (
    <div>
      <div className="page-header">
        <h1>{t('collection_title')} ({total})</h1>
        <div className="cta-row">
          <button className="btn" onClick={shareCollection}>{t('collection_share_collection')}</button>
          <Link className="btn primary" to="/collection/new">{t('dashboard_add_card')}</Link>
        </div>
      </div>

      <div className="browse">
        <aside className="filters" aria-label={t('collection_filters')}>
          <input type="search" placeholder={t('collection_search')} aria-label={t('btn_search')} value={q} onChange={(e) => setQ(e.target.value)} />
          <fieldset>
            <legend>{t('field_category')}</legend>
            {[['', 'collection_all_categories'], ['sports', 'category_sports'], ['tcg', 'category_tcg'], ['other', 'category_other']].map(([v, k]) => (
              <label key={k}><input type="radio" name="category" checked={category === v} onChange={() => setCategory(v)} /> {t(k)}</label>
            ))}
          </fieldset>
          <fieldset>
            <legend>{t('collection_col_status')}</legend>
            {[['', 'collection_all_statuses'], ...['owned', 'wanted', 'listed', 'sold', 'archived'].map((v) => [v, `status_${v}`])].map(([v, k]) => (
              <label key={k}><input type="radio" name="status" checked={status === v} onChange={() => setStatus(v)} /> {t(k)}</label>
            ))}
          </fieldset>
          <div className="filter-actions">
            {(q || category || status) && <button className="btn small" onClick={() => { setQ(''); setCategory(''); setStatus(''); }}>{t('collection_clear')}</button>}
            <button className="btn small" onClick={saveCurrentView}>{t('collection_save_view')}</button>
          </div>
        </aside>

        <div className="browse-main">
          <div className="browse-bar">
            <label className="inline-label">
              <input type="checkbox" checked={rows.length > 0 && selected.size === rows.length} onChange={toggleSelectAll} />
              {selected.size} {t('collection_selected')}
            </label>
            <label className="inline-label browse-sort">{t('collection_sort')}
              <select value={`${sort}:${dir}`} onChange={(e) => { const [c, d] = e.target.value.split(':'); setSort(c); setDir(d); }}>
                {!SORTS.some(([v]) => v === `${sort}:${dir}`) && <option value={`${sort}:${dir}`}>{sort.replace(/_/g, ' ')}</option>}
                {SORTS.map(([v, k]) => <option key={v} value={v}>{t(k)}</option>)}
              </select>
            </label>
            <span className="segmented">
              <button type="button" aria-pressed={view === 'grid'} onClick={() => setView('grid')}>{t('collection_view_grid')}</button>
              <button type="button" aria-pressed={view === 'list'} onClick={() => setView('list')}>{t('collection_view_list')}</button>
            </span>
          </div>

          {views.length > 0 && (
            <div className="saved-views">
              {views.map((v) => (
                <span className="saved-view-chip" key={v.name}>
                  <button className="btn small" onClick={() => applyView(v)}>{v.name}</button>
                  <button className="btn small danger" onClick={() => deleteView(v.name)}>x</button>
                </span>
              ))}
            </div>
          )}

          {selected.size > 0 && (
            <div className="bulk-bar">
              <span>{selected.size} {t('collection_selected')}</span>
              <select onChange={(e) => { if (e.target.value) { runBulk('set_status', e.target.value); e.target.value = ''; } }} defaultValue="">
                <option value="" disabled>Set status...</option>
                <option value="owned">{t('status_owned')}</option>
                <option value="wanted">{t('status_wanted')}</option>
                <option value="listed">{t('status_listed')}</option>
                <option value="sold">{t('status_sold')}</option>
                <option value="archived">{t('status_archived')}</option>
              </select>
              <input placeholder="Add tag..." value={bulkTag} onChange={(e) => setBulkTag(e.target.value)} style={{ width: 140 }} />
              <button className="btn small" onClick={() => { runBulk('add_tag', bulkTag); setBulkTag(''); }}>Add Tag</button>
              <a className="btn small" href={`/api/export/labels?ids=${[...selected].join(',')}`}>Print Labels</a>
              <button className="btn small" onClick={shareSelected}>Share Selected</button>
              <button className="btn small danger" onClick={() => runBulk('delete')}>Delete</button>
            </div>
          )}
          {shareUrl && (
            <p className="hint-text">
              Public link (no login needed): <a href={shareUrl} target="_blank" rel="noreferrer">{shareUrl}</a>
            </p>
          )}

          {view === 'grid' && (
            <div className="product-grid">
              {rows.map((c) => (
                <article key={c.id} className={`product ${selected.has(c.id) ? 'row-selected' : ''}`}>
                  <input type="checkbox" className="product-check" aria-label={c.player_or_character || c.set_name || `#${c.id}`} checked={selected.has(c.id)} onChange={() => toggleSelect(c.id)} />
                  <Link to={`/collection/${c.id}`} className="product-link">
                    <span className="product-image">
                      {c.image ? <img src={`/images/${c.image}`} alt="" loading="lazy" /> : <span className="no-image">{t('collection_no_image')}</span>}
                    </span>
                    <span className="product-set">{[c.set_name || c.team_or_set, c.year].filter(Boolean).join(' · ')}</span>
                    <span className="product-name">{c.player_or_character || '(unnamed)'}</span>
                    <span className="product-meta">{[c.card_number && `#${c.card_number}`, c.rarity || c.parallel_variant].filter(Boolean).join(', ')}</span>
                    <span className="product-meta">{[c.is_graded ? `${c.grading_company} ${c.grade}` : c.raw_condition, `${t('collection_col_qty')} ${c.quantity}`].filter(Boolean).join(' · ')}</span>
                    {c.current_value != null && <span className="product-price"><small>{t('collection_market_value')}</small> {money(c.current_value)}</span>}
                  </Link>
                  <span className="product-tags">
                    {c.status !== 'owned' && <span className={`badge status-${c.status}`}>{t(`status_${c.status}`)}</span>}
                    {!!c.is_consigned && <span className="badge">consigned</span>}
                    {!!c.for_trade && <span className="badge">trade</span>}
                  </span>
                </article>
              ))}
              {rows.length === 0 && <p className="empty">{t('collection_no_cards')}</p>}
            </div>
          )}

          {view === 'list' && (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th><input type="checkbox" checked={rows.length > 0 && selected.size === rows.length} onChange={toggleSelectAll} /></th>
                    <th className="sortable" onClick={() => toggleSort('player_or_character')}>{t('collection_col_player')}{sortIndicator('player_or_character')}</th>
                    <th>{t('collection_col_set')}</th>
                    <th className="sortable" onClick={() => toggleSort('year')}>{t('collection_col_year')}{sortIndicator('year')}</th>
                    <th>{t('collection_col_grade')}</th>
                    <th>{t('collection_col_qty')}</th>
                    <th className="sortable" onClick={() => toggleSort('cost_basis')}>{t('collection_col_cost')}{sortIndicator('cost_basis')}</th>
                    <th className="sortable" onClick={() => toggleSort('current_value')}>{t('collection_col_value')}{sortIndicator('current_value')}</th>
                    <th>{t('collection_col_status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c) => (
                    <tr key={c.id} className={selected.has(c.id) ? 'row-selected' : ''}>
                      <td><input type="checkbox" checked={selected.has(c.id)} onChange={() => toggleSelect(c.id)} /></td>
                      <td><Link to={`/collection/${c.id}`}>{c.player_or_character || '(unnamed)'}</Link></td>
                      <td>{c.set_name || c.team_or_set}</td>
                      <td>{c.year}</td>
                      <td>{c.is_graded ? `${c.grading_company} ${c.grade}` : c.raw_condition}</td>
                      <td>{c.quantity}</td>
                      <td className="num">{c.cost_basis != null ? `$${Number(c.cost_basis).toFixed(2)}` : ''}</td>
                      <td className="num">{c.current_value != null ? `$${Number(c.current_value).toFixed(2)}` : ''}</td>
                      <td>
                        <span className={`badge status-${c.status}`}>{t(`status_${c.status}`)}</span>
                        {!!c.is_consigned && <span className="badge" style={{ marginLeft: 4 }}>consigned</span>}
                        {!!c.for_trade && <span className="badge" style={{ marginLeft: 4 }}>trade</span>}
                      </td>
                    </tr>
                  ))}
                  {rows.length === 0 && (
                    <tr><td colSpan={9} style={{ textAlign: 'center', padding: '2rem' }}>{t('collection_no_cards')}</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
