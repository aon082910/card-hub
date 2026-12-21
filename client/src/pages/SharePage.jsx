import React, { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import ImageLightbox from '../components/ImageLightbox.jsx';

export default function SharePage() {
  const { token } = useParams();
  const [data, setData] = useState(undefined);
  const [error, setError] = useState(null);
  const [lightboxImg, setLightboxImg] = useState(null);

  useEffect(() => {
    fetch(`/api/public/share/${token}`)
      .then((r) => {
        if (!r.ok) throw new Error(r.status === 410 ? 'This share link has expired.' : 'Share link not found.');
        return r.json();
      })
      .then(setData)
      .catch((e) => setError(e.message));
  }, [token]);

  return (
    <div className="app-shell">
      <header className="nav">
        <div className="nav-brand">Card-Hub</div>
      </header>
      <main className="main-content">
        {error && <p className="error-text">{error}</p>}
        {!error && data === undefined && <p>Loading...</p>}
        {data && (
          <div>
            <h1>{data.label || (data.kind === 'wanted' ? 'Want List' : data.kind === 'collection' ? 'My Collection' : data.kind === 'for_trade' ? 'For Trade' : 'Shared Cards')}</h1>
            <p className="hint-text">A read-only view shared from someone's Card-Hub collection.</p>
            <div className="product-grid">
              {data.cards.map((c) => (
                <article className="product" key={c.id}>
                  <span className="product-image">
                    {c.image
                      ? <img src={c.image} alt={c.player_or_character} onClick={() => setLightboxImg({ src: c.image, alt: c.player_or_character })} />
                      : <span className="no-image">No image</span>}
                  </span>
                  <span className="product-set">{[c.set_name, c.year].filter(Boolean).join(' · ')}</span>
                  <span className="product-name">{c.player_or_character || c.set_name}</span>
                  <span className="product-meta">
                    {[c.card_number ? `#${c.card_number}` : null, c.is_graded ? `${c.grading_company} ${c.grade}` : c.raw_condition].filter(Boolean).join(' · ')}
                  </span>
                  {c.current_value != null && <span className="product-price"><small>Market value</small> ${Number(c.current_value).toFixed(2)}</span>}
                </article>
              ))}
              {data.cards.length === 0 && <p>No cards in this share.</p>}
            </div>
          </div>
        )}
      </main>
      {lightboxImg && <ImageLightbox src={lightboxImg.src} alt={lightboxImg.alt} onClose={() => setLightboxImg(null)} />}
    </div>
  );
}
