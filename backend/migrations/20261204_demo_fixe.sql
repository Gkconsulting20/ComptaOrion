-- Démo fixe (décision de Cap, 4 déc. 2026) : le pool de démos instantanées
-- est supprimé — une seule entreprise démo permanente (id 41), restaurée
-- chaque nuit par le reset (backend/scripts/reset-fixed-demo.js).
DROP TABLE IF EXISTS demo_pool;
