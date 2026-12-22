const { Stream } = require('./stream');
function adults(people) {
  const names = people
    .filter((p) => p.age >= 18)
    .map((p) => p.name);
  return names;
}
adults([{ name: 'a', age: 20 }, { name: 'b', age: 9 }]);
new Stream([1, 2, 3]).filter((n) => n > 1);
