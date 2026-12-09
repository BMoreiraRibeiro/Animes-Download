// Agendamento do download automático: "times" execuções repartidas por um dia ou por uma semana,
// cada uma com a sua parte da lista, por isso cada anime é verificado uma vez por período.
const DAY = 24 * 60 * 60 * 1000;

function currentSlot({ period, times, hour }, now = new Date()) {
    const days = period === 'week' ? 7 : 1;
    const anchor = new Date(now);
    anchor.setHours(hour, 0, 0, 0);
    if (days === 7) anchor.setDate(anchor.getDate() - (anchor.getDay() + 6) % 7); // segunda-feira
    if (anchor > now) anchor.setDate(anchor.getDate() - days);
    const length = days * DAY / times;
    const index = Math.min(times - 1, Math.floor((now - anchor) / length));
    return { index, id: `${anchor.getTime()}/${index}`, next: new Date(anchor.getTime() + (index + 1) * length) };
}

const share = (list, times, index) => list.filter((_, i) => i % times === index);

module.exports = { currentSlot, share };

// node schedule.js
if (require.main === module) {
    const assert = require('assert');
    const daily = { period: 'day', times: 4, hour: 3 };
    assert.equal(currentSlot(daily, new Date(2026, 11, 9, 3, 0)).index, 0);
    assert.equal(currentSlot(daily, new Date(2026, 11, 9, 9, 0)).index, 1);
    assert.equal(currentSlot(daily, new Date(2026, 11, 9, 2, 59)).index, 3); // ainda é o dia anterior
    assert.equal(currentSlot(daily, new Date(2026, 11, 9, 4, 0)).next.getHours(), 9);
    const weekly = { period: 'week', times: 7, hour: 3 };
    assert.equal(currentSlot(weekly, new Date(2026, 11, 7, 4, 0)).index, 0); // segunda
    assert.equal(currentSlot(weekly, new Date(2026, 11, 9, 4, 0)).index, 2); // quarta
    const list = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    assert.deepEqual([0, 1, 2, 3].flatMap(i => share(list, 4, i)).sort(), list);
    console.log('schedule OK');
}
