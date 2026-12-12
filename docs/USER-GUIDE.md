# Store Manager: quick guide for store staff

## Signing in
Use your own user name and password. Never share them. The first time, you will be asked to set your own password (at least 8 characters, letters and numbers).

## Top-right labels
- **Sheets: synced** (green): everything is also saved in the Google Sheet.
- **Sheets: n pending** (orange): it will catch up by itself.
- **Offline** (red): no internet. Keep working; new entries wait on this device.

## Gate Entry (gate staff)
1. **Gate Entry** → pick **Visitor**, **Vehicle** or **Material challan**.
2. Fill in the form. Add up to 3 photos or a scanned challan if you have them.
3. **Save entry (IN)**. Note the entry number shown, e.g. `GE/2026-27/0012`, then press **New entry** for the next one.
4. When they leave, find them under **Inside now** and press **Mark OUT**.

A material challan is only recorded at the gate. The store team enters its own GRN.

## Returnable material challan
1. **Challans** → check the date, type the vehicle number.
2. Add the material lines: description and quantity (up to 12, one printed page).
3. **Save challan**. The Ref number appears, e.g. `BHLS-CHL-26-27-0001`.
4. **Print challan** → print, or choose *Save as PDF*. Sign as authorised signatory; the receiver signs *Checked By*.

To reprint, press **Print** next to it in the list. A saved challan cannot be edited: make a new one.

## Adding a new item
**Stock & Items → + New item** → choose its **category** (LF Lifting & Rigging, PT Power Tools, MT Measuring & Testing, HF Hardware & Fasteners, CC Consumables & Chemicals, ELE Electrical, SF Safety) → name, unit, minimum level. The code is made for you, e.g. `BHLS-LF-0003`, and never changes, so pick the category carefully.

## Receiving material (GRN)
**GRN Inward → + New GRN** → enter the supplier and invoice/DC → for each item, type its code or name, pick it, and enter the quantity → **Save GRN**. Print the slip and have it signed.

## Issuing material (MIS)
**Material Issue → + Issue material** → who it is for, the site and the purpose → items and quantities. The *In stock* column shows what is available. Tick **Returnable** for tools and rigging that must come back → **Save** → **Print slip** and get it signed by the receiver.

## Taking material back (Return)
Open the issue slip → **Record return**. For each line, enter how many came back **Good**, **Damaged** or **Lost**.
- Only some items back today? Enter only those. The slip stays **Partial**.
- Everything back in good condition? Click **Everything back in good condition**.

## Stock audit (physical count)
**Stock Audit → Start stock audit** → print the count sheet if you like → enter the physical quantity for every item → **Save counts** (you can save as often as you like). An Admin then posts the differences to stock.

## Alerts
The dashboard shows **Out of stock** and **Low stock** items. Admin sets each item's *minimum level* on the item.

## Admin only
- **Cancel** a slip with a reason. Stock is reversed automatically.
- **Post or discard** a stock audit.
- **Damaged stock**: repaired (back to good) or scrapped.
- **Users**, **Settings & Sync**.

## Offline queue
If an entry could not be sent, it is listed under **Offline Queue** and sent automatically when the connection is back.
**Not accepted** means the server refused it (for example, the stock had already been issued). Read the reason, then enter it again correctly or discard it.
