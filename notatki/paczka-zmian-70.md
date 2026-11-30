# Paczka zmian 70: pętla przy dzisiejszych wpisach czasu (30.11.2026)

Wątek: „Napraw zapętlone poprawianie dzisiejszych wpisów czasu”. Pilne, wdrożone od razu na słowo Piotra „Zareaguj i popraw”.

## Co się stało
1. 12:45 UTC agent zrobił szkic dnia 30.11. Piotr poprawił dwa tytuły, czasy i start/koniec dnia, zatwierdził (12:48).
2. Bieg wysyłki odmówił (wiersze 5 i 6 bez Od/Do) i oddał krok z „RĘCZNIE:”. Nic nie poszło do Pirxey Time.
3. Oddanie „RĘCZNIE:” usuwało szkic z kartki (paczka 50). Bez szkicu dzień zniknął z kalendarza miesiąca, a kafelek dziś znów pokazał „dziś: dodaj”.
4. Kafelek nie dawał żadnej reakcji po kliknięciu, więc 4 kliknięcia = 4 prośby „Dodaj dzisiejszy dzień.”.
5. Agent zbudował dzień od zera (13:31) i ręczne poprawki Piotra przepadły.

## Zmiany
- Kod: oddanie „RĘCZNIE:” zostawia szkic-arkusz dnia na kartce (bez zgody), więc dzień zostaje w kalendarzu, a poprawki Piotra nie giną (`src/lib/repo.ts` handToOwner).
- Kod: identyczna wiadomość w tym samym miejscu, póki poprzednia czeka bez odpowiedzi (30 min), nie trafia drugi raz do kolejki (`src/lib/intake.ts`, `repo.hasPendingSame`).
- Kod: kafelek „dziś: dodaj” po kliknięciu pokazuje „w kolejce” i jest wyłączony (`src/components/MonthDays.tsx`).
- Zasada w bazie „Time entries for Pirxey Time”: nowa sekcja „Entries Piotr already has” (sprawdź jego wpisy z tego dnia filtrem po użytkowniku, nie dubluj; dzień wpisany ręcznie = skip_step; powtórzona prośba = jedna; poprawki Piotra zostają przy poprawianiu szkicu).
- Dane: krok 26 (30.11) dostał z powrotem wersję Piotra z 12:48 (6 wierszy, 08:30–16:55), odtworzoną z biegu wysyłki na Macu.

## Do sprawdzenia przez Piotra
- Wiersze 5 i 6 kroku 26 potrzebują Od/Do, inaczej wysyłka znowu odda krok (teraz już bez kasowania szkicu).
