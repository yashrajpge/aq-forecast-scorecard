-- Metric views over scored_forecasts.
--
-- Errors are reported per station, parameter, model and month so a single
-- station's bad fortnight cannot hide inside a global average. Skill scores are
-- relative to persistence, computed in the same slice, which is the comparison
-- that matters: a model that cannot beat "tomorrow looks like today" has not
-- earned its place.

DROP VIEW IF EXISTS model_month_scores;
CREATE VIEW model_month_scores AS
SELECT
    station_id,
    parameter,
    model,
    substr(target_date, 1, 7)      AS month,
    COUNT(*)                       AS n_days,
    AVG(abs_error)                 AS mae,
    sqrt(AVG(sq_error))            AS rmse,
    AVG(predicted)                 AS mean_predicted,
    AVG(actual)                    AS mean_actual
FROM scored_forecasts
GROUP BY station_id, parameter, model, month;

-- Skill score against persistence in the same station, parameter and month:
--   1 - model_mae / persistence_mae
-- Positive means the model beat persistence on that slice; zero means it did
-- no better; negative means it did worse. A slice where persistence has no MAE
-- (no paired days) yields NULL rather than a flattering zero.
DROP VIEW IF EXISTS model_skill;
CREATE VIEW model_skill AS
SELECT
    m.station_id,
    m.parameter,
    m.model,
    m.month,
    m.n_days,
    m.mae,
    m.rmse,
    p.mae                                  AS persistence_mae,
    CASE WHEN p.mae > 0 THEN 1.0 - m.mae / p.mae END AS skill_vs_persistence
FROM model_month_scores m
JOIN model_month_scores p
  ON p.station_id = m.station_id
 AND p.parameter  = m.parameter
 AND p.month      = m.month
 AND p.model      = 'persistence';

-- Exceedance verification, the categorical side of the scorecard:
--   hits       forecast above the level, day actually above it
--   misses     forecast below, day above
--   false_alarms forecast above, day below
--   correct_negatives  forecast below, day below
-- POD (probability of detection) and FAR (false alarm ratio) are the standard
-- pair: POD says how many exceedance days were caught, FAR how many alarms were
-- wrong. Both are NULL when their denominator is empty, never 0.
DROP VIEW IF EXISTS exceedance_scores;
CREATE VIEW exceedance_scores AS
SELECT
    station_id,
    parameter,
    model,
    substr(target_date, 1, 7) AS month,
    threshold_label,
    COUNT(*)                                                     AS n_days,
    SUM(predicted_exceedance * actual_exceedance)                AS hits,
    SUM((1 - predicted_exceedance) * actual_exceedance)          AS misses,
    SUM(predicted_exceedance * (1 - actual_exceedance))          AS false_alarms,
    SUM((1 - predicted_exceedance) * (1 - actual_exceedance))    AS correct_negatives,
    SUM(actual_exceedance)                                       AS actual_exceedance_days,
    CASE WHEN SUM(actual_exceedance) > 0
         THEN 1.0 * SUM(predicted_exceedance * actual_exceedance) / SUM(actual_exceedance) END AS pod,
    CASE WHEN SUM(predicted_exceedance) > 0
         THEN 1.0 * SUM(predicted_exceedance * (1 - actual_exceedance)) / SUM(predicted_exceedance) END AS far
FROM scored_forecasts
WHERE threshold IS NOT NULL
GROUP BY station_id, parameter, model, month, threshold_label;

-- Coverage of the record itself, because a scorecard built on thin days is not
-- a scorecard. This is the honesty layer: what fraction of the month's days
-- carried enough samples to be scored at all.
DROP VIEW IF EXISTS data_coverage;
CREATE VIEW data_coverage AS
SELECT
    station_id,
    parameter,
    substr(local_date, 1, 7) AS month,
    COUNT(*)                                     AS days_present,
    SUM(CASE WHEN coverage >= 2.0 / 3 THEN 1 ELSE 0 END) AS days_scorable,
    ROUND(AVG(coverage), 4)                      AS mean_coverage,
    MIN(coverage)                                AS min_coverage
FROM daily
GROUP BY station_id, parameter, month;
