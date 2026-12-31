// Pluggable market-value lookup.
//
// 'manual' - no automatic lookup, you enter values by hand.
// 'tcgdex' - free, keyless, live Pokemon TCG pricing (TCGplayer USD via api.tcgdex.net).
// 'ygoprodeck' - free, keyless, live Yu-Gi-Oh pricing (TCGplayer via db.ygoprodeck.com).
// 'scryfall' - free, keyless, live Magic: The Gathering pricing (USD via Scryfall).
// 'cardhoarder' - free, keyless, Magic: The Gathering MTGO ticket pricing (Scryfall
//            already aggregates Cardhoarder's tix price per print - no separate API needed).
// 'cardkingdom' - free, keyless, Magic: The Gathering retail pricing from Card Kingdom's
//            public bulk pricelist (cached in-process, refreshed every 12h).
// 'pokewallet' - Pokemon TCG pricing via pokewallet.io - requires a free API key.
// 'ebay' - active-listing median price via eBay's Browse API (client_credentials app
//            token) - requires an eBay developer app Client ID/Secret. Note: this is
//            asking-price data from currently active listings, not sold comps - eBay's
//            sold-comps API (Marketplace Insights) requires separate limited approval
//            most developer accounts don't have.
// 'tcgplayer' - direct TCGplayer pricing - requires a TCGplayer partner-program app
//            (client_id/secret). Implemented per TCGplayer's published API contract;
//            unverified against a live account (no partner credentials available here).

const { getSetting } = require('../db');
const {
  searchPokemon, listPokemonSets, getPokemonCard, searchYugioh, pokewalletLookup, searchMagic,
  findCardKingdomPrice, ebaySearchActiveListings, tcgplayerLookup,
} = require('./cardLookup');

async function manualProvider() {
  throw new Error('Manual pricing is selected - no automatic lookup is available. Enter a value directly on the card.');
}

function cardSearchTerm(card) {
  return card.player_or_character || card.set_name || null;
}

// --- Finding the exact printing. A name alone fits many printings with very different prices, so a price is used
// only when the name and the set and number entered on the card leave exactly one. Otherwise the lookup asks.
const plain = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
// "#004/102" and "4" are the same number.
const plainNumber = (s) => plain(String(s ?? '').split('/')[0]).replace(/^0+(?=.)/, '');

function requireName(card) {
  if (!plain(card.player_or_character)) throw new Error('Card needs a Player/Character (the name of the card) to look up a price.');
  return String(card.player_or_character).trim();
}

// Team/Set is an older field that can still hold the previous set, so it counts only without a Set Name.
const cardSet = (card) => plain(card.set_name) || plain(card.team_or_set);

// Two-faced cards are listed as "Front // Back"; the front name is enough.
function sameName(name, wanted) {
  return plain(name) === plain(wanted) || plain(String(name).split(' // ')[0]) === plain(wanted);
}

// The one printing that fits, from candidates with name, number, setName and rarity. A set or number the source
// does not give for a candidate (undefined) is not compared.
function pickPrinting(card, candidates, source) {
  const name = requireName(card);
  const number = plainNumber(card.card_number);
  const set = cardSet(card);
  const named = candidates.filter((c) => sameName(c.name, name));
  if (!named.length) throw new Error(`No ${source} card is named exactly "${name}". Check Player/Character, Set Name and Card #.`);
  let fits = named.filter((c) => (!number || plainNumber(c.number) === number) && (!set || c.setName === undefined || plain(c.setName) === set));
  if (!fits.length) throw new Error(`${source} has "${name}", but not with this Set Name and Card #. Correct them, or enter the value yourself.`);
  if (fits.length > 1 && card.rarity) {
    const sameRarity = fits.filter((c) => plain(c.rarity) === plain(card.rarity));
    if (sameRarity.length) fits = sameRarity;
  }
  if (fits.length > 1) throw new Error(`${source} has ${fits.length} printings of "${name}" that fit. Enter the Set Name and Card # (and the rarity) to tell them apart.`);
  return fits[0];
}

async function tcgdexProvider(card) {
  let results = await searchPokemon(requireName(card));
  // The search does not say which set a card is in, so find the set by name first; its id starts the card id.
  const set = cardSet(card);
  if (results.length && set) {
    const ids = (await listPokemonSets()).filter((s) => plain(s.name) === set).map((s) => `${s.id}-`);
    if (!ids.length) throw new Error(`TCGdex has no set named "${card.set_name || card.team_or_set}". Correct the Set Name, or enter the value yourself.`);
    results = results.map((r) => ({ ...r, setName: ids.some((id) => r.id.startsWith(id)) ? set : null }));
  }
  const detail = await getPokemonCard(pickPrinting(card, results, 'TCGdex').id);
  if (detail.marketPriceUsd == null) throw new Error(`Found "${detail.name}" on TCGdex, but no TCGplayer price is available for it.`);
  return detail.marketPriceUsd;
}

async function ygoprodeckProvider(card) {
  const results = await searchYugioh(requireName(card));
  const pick = pickPrinting(card, results.flatMap((r) => r.printings), 'YGOPRODeck');
  if (pick.marketPriceUsd == null) throw new Error(`Found "${pick.name}" on YGOPRODeck, but no price is available for this set.`);
  return pick.marketPriceUsd;
}

async function pokewalletProvider(card) {
  const term = cardSearchTerm(card);
  if (!term) throw new Error('Card needs a Player/Character or Set Name to look up a price.');
  const apiKey = getSetting('pokewallet_api_key');
  const result = await pokewalletLookup(term, apiKey);
  const price = result && (result.market_price ?? result.mid_price);
  if (price == null) throw new Error(`No PokéWallet price found for "${term}".`);
  return price;
}

async function findMagicPrinting(card) {
  // Exact name, every printing. The number goes into the search too: a long list comes in pages, and only the
  // first page is read.
  const name = requireName(card).replace(/"/g, '');
  const number = plainNumber(card.card_number);
  const results = await searchMagic(`!"${name}"${number ? ` cn:"${number}"` : ''}`, { allPrintings: true });
  if (!number && results.length >= 175) throw new Error(`Scryfall has too many printings of "${name}" to be sure. Enter the Card # to tell them apart.`);
  return pickPrinting(card, results, 'Scryfall');
}

async function scryfallProvider(card) {
  const pick = await findMagicPrinting(card);
  if (pick.marketPriceUsd == null) throw new Error(`Found "${pick.name}" on Scryfall, but no USD price is available for it (may be foil-only or a digital-only printing).`);
  return pick.marketPriceUsd;
}

async function cardhoarderProvider(card) {
  const pick = await findMagicPrinting(card);
  if (pick.priceTixCardhoarder == null) throw new Error(`Found "${pick.name}", but no Cardhoarder (MTGO ticket) price is listed for it.`);
  return pick.priceTixCardhoarder;
}

async function cardkingdomProvider(card) {
  const term = cardSearchTerm(card);
  if (!term) throw new Error('Card needs a Player/Character or Set Name to look up a price.');
  const price = await findCardKingdomPrice(term);
  if (price == null) throw new Error(`No Card Kingdom listing found for "${term}".`);
  return price;
}

async function ebayProvider(card) {
  const clientId = getSetting('ebay_client_id');
  const clientSecret = getSetting('ebay_client_secret');
  if (!clientId || !clientSecret) {
    throw new Error('eBay price lookup requires a Client ID and Client Secret in Settings (register a developer app at developer.ebay.com).');
  }
  const term = cardSearchTerm(card);
  if (!term) throw new Error('Card needs a Player/Character or Set Name to look up a price.');
  const { medianPrice, sampleSize } = await ebaySearchActiveListings(term, clientId, clientSecret);
  if (medianPrice == null) throw new Error(`No active eBay listings found for "${term}".`);
  if (sampleSize < 3) throw new Error(`Only ${sampleSize} active eBay listing(s) found for "${term}" - too few for a reliable estimate.`);
  return medianPrice;
}

async function tcgplayerProvider(card) {
  const clientId = getSetting('tcgplayer_client_id');
  const clientSecret = getSetting('tcgplayer_client_secret');
  if (!clientId || !clientSecret) {
    throw new Error('TCGplayer price lookup requires a Client ID and Client Secret in Settings (apply for partner API access at docs.tcgplayer.com).');
  }
  const term = cardSearchTerm(card);
  if (!term) throw new Error('Card needs a Player/Character or Set Name to look up a price.');
  const { marketPrice } = await tcgplayerLookup(term, clientId, clientSecret);
  return marketPrice;
}

const PROVIDERS = {
  manual: manualProvider,
  tcgdex: tcgdexProvider,
  ygoprodeck: ygoprodeckProvider,
  pokewallet: pokewalletProvider,
  scryfall: scryfallProvider,
  cardhoarder: cardhoarderProvider,
  cardkingdom: cardkingdomProvider,
  ebay: ebayProvider,
  tcgplayer: tcgplayerProvider,
};

async function lookupPrice(card) {
  const providerKey = getSetting('price_provider', 'manual');
  const provider = PROVIDERS[providerKey] || manualProvider;
  return provider(card);
}

module.exports = { lookupPrice, PROVIDERS };
