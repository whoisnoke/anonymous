# Testfälle n.auth

Alle Daten sind ausgedacht. IBANs und Steuer-ID haben gültige Prüfziffern.
FINs sind formal plausibel, gehören aber zu keinem echten Fahrzeug.

## Was jeder Fall prüft

| Fall | Schwerpunkt | Fallen (dürfen NICHT erkannt werden) |
|---|---|---|
| 02-unfallbericht | 2 Personen, Geburtsdaten, Adresse über 2 Zeilen, eVB | Unfalldatum, Aktenzeichen der Polizei, Straßennamen des Unfallorts, „Flensburg“ |
| 03-email-verkehr | E-Mail-Kopf, Signatur, Telefon in 2 Formaten, E-Mail in GROSSBUCHSTABEN | „Der Koch aus unserer Kantine“, Firmenadresse, Funktionspostfach |
| 04-antrag-sepa | Steuer-ID, IBAN, BIC, FIN, Wunschkennzeichen mit E, Doppelname, Titel „Dr.“ | Kreditinstitut, Antragsdatum, „Husum“ im Feld „Ort, Datum“ |
| 05-pruefbericht | FIN, Kennzeichen, Halter am Ende | Prüfbericht-Nr., Typschlüssel, Reifendimension, Kilometerstand, Erstzulassung, **„Hauptuntersuchung“ (17 Buchstaben!)**, **„ZB1ANTRAG2026DE07“ (17 Zeichen, sieht aus wie FIN)** |
| 06-faer-auskunft | Name/Vorname getrennt, Führerschein-Nr., Tattag | Rechtskraft-/Auskunftsdatum, KBA-Anschrift, Punktestand |
| 07-negativ-pressemitteilung | erwartet: **nichts** – misst reine Fehltreffer | Zahlen, Prozente, Datum, Bundesländer, Marken, „Flensburg“ |
| 08-namen-als-woerter | Nachnamen, die normale Wörter sind | „der Bauer“, „im Winter“, „ein Fischer“, „Wolf-Nachweis“ |
| 09-tabelle | CSV-Zeilen, Kennzeichen mit/ohne Bindestrich, mehrere FINs | Spaltenköpfe |
| 10-formatvarianten | IBAN ohne Leerzeichen, Telefon in 3 Formaten, Kleinschreibung, Umlaut-Kennzeichen, Datum ISO + ohne Nullen | – |

## Bewusste Entscheidungen im Soll-Ergebnis

- **Datum:** Nur Geburtsdaten und der Tattag (personenbezogen) sind Soll-Treffer.
  Unfall-, Bescheid-, Erstzulassungs- und Auskunftsdaten nicht. n.auth schwärzt
  derzeit vermutlich alle Daten automatisch – das zeigt sich als Fehltreffer.
- **Behörden, Firmen, Städte als Behördensitz:** kein Soll-Treffer.
  Geburtsorte schon (Kategorie ORT).
- **Polizeibeamter „PK Hansen“, Prüfingenieur:** als PERSON erwartet
  (Mitarbeitende sind auch personenbezogen). Wenn du das anders siehst,
  aus der JSON streichen.

## Kategorien anpassen

Die Kategorienamen müssen exakt den Strings aus `CANDIDATE_CATEGORY_MAP`
entsprechen. Neu und noch nicht in n.auth: `FIN`, `KENNZEICHEN`, `BIC`,
`STEUER_ID`, `EVB`, `FUEHRERSCHEIN`, `AKTENZEICHEN`.

## Granularität

Das Skript vergleicht exakte Texte. Wenn n.auth z. B. „Lea“ und „Brodersen“
einzeln statt „Lea Brodersen“ meldet, zählt das als verpasst + zu viel.
Dann entweder die Soll-Einträge aufteilen oder im Skript auf
Überlappung der Positionen umstellen.
