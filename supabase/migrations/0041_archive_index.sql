-- Paczka 87 pkt 2: Archiwum jako kanwa doczytuje ukończone zadania porcjami po 7 dni od najnowszych (kursor po dacie zamknięcia).
create index if not exists tasks_owner_done on tasks(owner_id, done_at desc) where done_at is not null and deleted_at is null;
