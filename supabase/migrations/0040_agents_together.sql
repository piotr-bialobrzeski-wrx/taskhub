-- Paczka 84: Claude i GPT pracują razem. Zamiast przełącznika Claude | GPT każdy agent ma włącznik (users.settings.agents),
-- a domyślnie wszystko robi Claude. Inny agent tylko na życzenie Piotra: zadanie albo krok dostaje agent (kto robi)
-- i check_by (kto sprawdza po skończeniu). Wynik sprawdzenia leży w steps.check.
alter table tasks add column if not exists agent text;      -- null = Claude
alter table steps add column if not exists agent text;      -- null = jak zadanie (domyślnie Claude)
alter table steps add column if not exists check_by text;   -- null = bez sprawdzenia
alter table steps add column if not exists "check" jsonb;   -- {by, at, ok, notes}: ostatnie sprawdzenie
