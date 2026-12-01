-- Paczka 75: kilka biegów mostka naraz (domyślnie do 5, liczbę ustawia aplikacja na Macu).
-- Do tej pory jeden otwarty bieg na właściciela pilnował unikalny indeks. Teraz pilnuje tego serwer przy starcie biegu
-- (blokada na właściciela w transakcji): bieg nowej aplikacji bierze jedną pozycję kolejki (item) i blokuje jej krok
-- (lock_step) albo całe zadanie (lock_task bez lock_step: rozpisanie, wiadomość do zadania). Bieg starej aplikacji (item null)
-- dalej wymaga, żeby nic innego nie pracowało, i blokuje wszystko.
drop index if exists bridge_runs_one_open;
create index if not exists bridge_runs_open on bridge_runs(owner_id) where ended_at is null;
alter table bridge_runs add column if not exists item text;        -- klucz pozycji kolejki (step:…, chat:…, task:…, answer:…, title:…, canvas, send:…)
alter table bridge_runs add column if not exists lock_task uuid;   -- zadanie pozycji (null przy wiadomości z głównej kanwy)
alter table bridge_runs add column if not exists lock_step uuid;   -- krok pozycji; null przy lock_task = całe zadanie

-- Koszt sygnału (lekcja z 2026-11-12): kilka biegów naraz to kilka razy więcej zapisów w bridge_runs. Puls biegu co 30 s zmienia tylko
-- touched_at (a znacznik czasu mark_at/close_at zmienia się przy każdym wywołaniu) i nikomu nie jest potrzebny jako sygnał (strona pokazuje notatkę, krok i dotknięte kroki), więc taki zapis nie wysyła sygnału.
drop trigger if exists th_live on bridge_runs;
drop trigger if exists th_live_upd on bridge_runs;
create trigger th_live after insert or delete on bridge_runs for each row execute function th_live_ping();
create trigger th_live_upd after update on bridge_runs for each row
  when (row(new.note, new.step_id, new.task_id, new.ended_at, new.stop_at, new.steps, new.model_used, new.outcome)
        is distinct from row(old.note, old.step_id, old.task_id, old.ended_at, old.stop_at, old.steps, old.model_used, old.outcome))
  execute function th_live_ping();
