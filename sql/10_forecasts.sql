-- The forecasters, expressed as SQL over the daily table.
--
-- Every model is a deterministic baseline: nothing is trained, nothing is
-- random, and each forecast for a target date uses only data from before that
-- date. That is the point - a scorecard is only meaningful if the comparison
-- is honest about what the forecaster could have known.
--
--   persistence    tomorrow looks like today
--   weekly_naive   tomorrow looks like the same weekday last week
--   yearly_naive   tomorrow looks like the same calendar day a year earlier
--   trend_ols      a straight line fitted by ordinary least squares to the
--                  previous 14 days, extrapolated to the target day
--
-- trend_ols is the only fitted model here, and the fit is done in SQL: the
-- slope is (n*SUM(xy) - SUM(x)SUM(y)) / (n*SUM(x^2) - SUM(x)^2) over the
-- window, with x measured in days before the target (so x = 0 is the target
-- and the intercept is the prediction). It refuses a window of fewer than ten
-- days: a line through three points is not a forecast.
--
-- A forecast row carries made_on, the last date whose data it uses, so a query
-- can refuse a forecast that leans on the target day itself.

DROP VIEW IF EXISTS forecasts;
CREATE VIEW forecasts AS
SELECT
    d.station_id,
    d.parameter,
    d.local_date              AS target_date,
    'persistence'             AS model,
    date(d.local_date, '-1 day') AS made_on,
    p.mean                    AS predicted
FROM daily d
JOIN daily p
  ON p.station_id = d.station_id
 AND p.parameter  = d.parameter
 AND p.local_date = date(d.local_date, '-1 day')
WHERE d.coverage >= 2.0 / 3          -- a forecast is scored only on solid days
UNION ALL
SELECT
    d.station_id,
    d.parameter,
    d.local_date              AS target_date,
    'weekly_naive'            AS model,
    date(d.local_date, '-7 day') AS made_on,
    w.mean                    AS predicted
FROM daily d
JOIN daily w
  ON w.station_id = d.station_id
 AND w.parameter  = d.parameter
 AND w.local_date = date(d.local_date, '-7 day')
WHERE d.coverage >= 2.0 / 3
UNION ALL
SELECT
    d.station_id,
    d.parameter,
    d.local_date              AS target_date,
    'yearly_naive'            AS model,
    date(d.local_date, '-1 year') AS made_on,
    y.mean                    AS predicted
FROM daily d
JOIN daily y
  ON y.station_id = d.station_id
 AND y.parameter  = d.parameter
 AND y.local_date = date(d.local_date, '-1 year')
WHERE d.coverage >= 2.0 / 3
UNION ALL
SELECT
    d.station_id,
    d.parameter,
    d.local_date              AS target_date,
    'trend_ols'               AS model,
    date(d.local_date, '-1 day') AS made_on,
    AVG(w.mean) - ((COUNT(*) * SUM((julianday(w.local_date) - julianday(d.local_date)) * w.mean)
                    - SUM(julianday(w.local_date) - julianday(d.local_date)) * SUM(w.mean)) /
                   NULLIF(COUNT(*) * SUM((julianday(w.local_date) - julianday(d.local_date)) *
                                         (julianday(w.local_date) - julianday(d.local_date)))
                          - SUM(julianday(w.local_date) - julianday(d.local_date)) *
                            SUM(julianday(w.local_date) - julianday(d.local_date)), 0)) *
    AVG(julianday(w.local_date) - julianday(d.local_date))
                              AS predicted
FROM daily d
JOIN daily w
  ON w.station_id = d.station_id
 AND w.parameter  = d.parameter
 AND w.local_date >= date(d.local_date, '-14 day')
 AND w.local_date <  d.local_date
WHERE d.coverage >= 2.0 / 3
GROUP BY d.station_id, d.parameter, d.local_date
HAVING COUNT(*) >= 10;      -- a fit on fewer days is not a forecast

-- A forecast joined to what actually happened, with the error terms the metric
-- views need. The made_on guard is repeated here on purpose: a view that
-- silently scored a forecast against its own input would flatter every model.
DROP VIEW IF EXISTS scored_forecasts;
CREATE VIEW scored_forecasts AS
SELECT
    f.station_id,
    f.parameter,
    f.model,
    f.target_date,
    f.made_on,
    f.predicted,
    d.mean                                          AS actual,
    d.units,
    abs(f.predicted - d.mean)                       AS abs_error,
    (f.predicted - d.mean) * (f.predicted - d.mean) AS sq_error,
    CASE WHEN f.predicted > t.threshold THEN 1 ELSE 0 END AS predicted_exceedance,
    CASE WHEN d.mean      > t.threshold THEN 1 ELSE 0 END AS actual_exceedance,
    t.threshold,
    t.label                                         AS threshold_label
FROM forecasts f
JOIN daily d
  ON d.station_id = f.station_id
 AND d.parameter  = f.parameter
 AND d.local_date = f.target_date
LEFT JOIN thresholds t
  ON t.parameter = f.parameter
 AND t.units     = d.units
WHERE f.made_on < f.target_date;
