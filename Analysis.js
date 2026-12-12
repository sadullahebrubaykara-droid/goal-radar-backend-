function analyzeMatch(match) {
      const minute = Number(match.minute || 0);
        const homeGoals = Number(match.home_score || 0);
          const awayGoals = Number(match.away_score || 0);

            const totalGoals = homeGoals + awayGoals;
              const remaining = Math.max(0, 90 - minute);

                const baseRate = 0.025;
                  const pressureFactor = Math.min(1.5, remaining / 45);

                    let goalProbability =
                        (1 - Math.exp(-baseRate * remaining * pressureFactor)) * 100;

                          if (totalGoals >= 4) goalProbability *= 0.85;
                            if (minute >= 90) goalProbability = 5;

                              goalProbability = Math.max(
                                  1,
                                      Math.min(95, goalProbability)
                                        );

                                          return {
                                              minute,
                                                  score: `${homeGoals}-${awayGoals}`,
                                                      next_goal_probability: Number(goalProbability.toFixed(1)),
                                                          next_goal: goalProbability >= 50 ? "OLASI" : "KESIN DEGIL"
                                                            };
                                                            }

                                                            module.exports = { analyzeMatch };
}