# Card-Hub design rules

Read this before you change `client/src/styles.css` or the pages in `client/src/`. It is short on purpose. If a change needs something this file does not cover, add the rule here first, then build it.

## Reference

**TCGplayer** (tcgplayer.com, the trading card marketplace). Card collectors already know how to browse there. Values below were read from its search page on 2026-12-20: text `#121212`, second text `#5E616C`, white page, Inter, 8px corners.

- A white header with a big search box in the middle: a category list on its left, a filled Search button on its right. The page links sit in one row under it.
- Browse pages have filters on the left and a grid of cards on the right. The picture comes first, then the set, the name, the number and rarity, and the price in green.
- A card page has three parts: the picture, the facts, and a box with the price and the main buttons.

What we change on purpose:

- It is a collection, not a shop. No carts, sellers, stars or offers. The price is "Market value", next to "Your cost".
- Grid and List views. List is the old table, with the same bulk actions.
- A dark theme, which the reference does not have. The header button switches it, and the system setting is the default.
- Inter only if it is installed, else the system font. Nothing is loaded from other sites.
- The main color is our own violet, not the reference's blue.
- No logo, icons, main color or wording from the reference.

## Colors

| Name | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#f5f6f8` | `#121317` | Page. |
| `--panel` / `--panel-2` | `#ffffff` / `#eef0f4` | `#1b1d23` / `#262931` | Header, cards, fields / quiet fills. |
| `--border` / `--control` | `#d8dbe2` / `#858a97` | `#343843` / `#7d8392` | Lines / field and button lines. |
| `--text` / `--text-dim` | `#121212` / `#5a5d68` | `#ececf0` / `#a9adb9` | Text / labels, set names, hints. |
| `--accent` / `--accent-soft` | `#5b3cc4` / `#eeeafb` | `#bfadff` / `#322a55` | Links, current page / picked items. |
| `--cta` | `#5b3cc4` | `#6a4bd6` | Main buttons, always with white text. |
| `--positive` | `#12733a` | `#5fd08d` | Prices and profit. |
| `--negative`, `--danger` | `#c0202c` | `#ff8a8f` | Loss, errors, Delete. |
| `--warn` | `#8a5300` | `#e8b04a` | Wanted, duplicates, warnings. |

Text must pass 4.5:1 and field lines 3:1, in both themes.

## Fonts

- Page title 1.6rem, weight 700. Panel title 1.1rem, weight 700. Body 0.9 to 1rem. Set names and card facts 0.8rem. The price on a card page is 1.9rem.
- Money in tables is on the right (`num`), with numbers of equal width.

## Spacing and shape

- Corners are 8px, tags 4px. A card gets a soft shadow only when the pointer is on it.
- The page is up to 1360px wide. Filters are 220px. Card pictures are 210px high and never cropped.
- Below 1000px the price box moves under the facts. Below 760px the filters go on top, the grid has two columns and the header scrolls away.

## Panels

- `.panel` with an `h2` first. `.product-grid` with `.product` for any group of cards that has pictures, the public share page too.
- A card without a picture gets a dashed box that says "No image".

## Tables

- Every table goes in `.table-scroll`, so the page never scrolls sideways. Header in `--text-dim`, one line between rows.
- An empty table says so in one row.

## Forms and buttons

- Labels above fields. Fields are white with a gray line.
- One violet button (`btn primary`) per form. Other buttons are white with a line. Delete is red text without a line.
- Buttons use words, not emoji.

## Tags

- `.badge`: small, square corners, bold. Violet for Listed, green for Sold, amber for Wanted, gray for the rest. "Owned" is not shown in the grid because most cards are.

## Words in the UI

- Use the words collectors use: set, number, rarity, near mint, graded.
- New words go in `i18n.jsx` in English, Spanish and French.

## Do not

- Do not add emoji.
- Do not crop card pictures.
- Do not write color values in the pages; use the names above or a class.
