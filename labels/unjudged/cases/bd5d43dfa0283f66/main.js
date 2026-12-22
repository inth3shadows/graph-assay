const { sumHours } = require('./hours');
function summary(person) {
  const card = {
    name: person.name.toUpperCase(),
    hours: sumHours(person.days),
  };
  return card;
}
summary({ name: 'lin', days: [8, 7, 6] });
