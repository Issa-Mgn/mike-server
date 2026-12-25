const test = require('node:test');
const assert = require('node:assert/strict');
const { enforceCommentedEvidence } = require('../services/analysisPipeline');

const messagesById = new Map(Array.from({ length: 5 }, (_, index) => {
  const id = index + 1;
  return [id, {
    id,
    author: id < 5 ? 'Mia' : 'Noé',
    timestamp: `04/03/26, 10:0${index}`,
    message: `Synthetic source message ${id} keeps the conversation moving with a specific plan and follow through.`,
    sourceType: 'conversation'
  }];
}));

const longComment = 'Mike explains the observed pattern, connects it to the exchange, and gives a specific opinion based on what happened in this scene.';

test('report evidence is unique, commented, short, and capped per block and participant', () => {
  const raw = {
    patterns_transversaux: [{
      interpretation: longComment,
      citations: [
        { id: 1, auteur: 'Mia', citation: messagesById.get(1).message },
        { id: 2, auteur: 'Mia', citation: messagesById.get(2).message }
      ]
    }],
    participants: [{
      nom: 'Mia',
      preuves: [1, 2, 3, 4].map(id => ({ id, auteur: 'Mia', citation: messagesById.get(id).message, pourquoi: longComment }))
    }],
    sous_entendus: [{
      observation: longComment,
      indice: { id: 5 }
    }]
  };

  const report = enforceCommentedEvidence(raw, messagesById);
  assert.equal(report.patterns_transversaux[0].citations.length, 1);
  assert.equal(report.sous_entendus[0].indice.auteur, 'Noé');
  assert.equal(report.sous_entendus[0].indice.id, 5);
  assert.ok(report.participants[0].preuves.length <= 3);
  const citations = [
    ...report.patterns_transversaux.flatMap(pattern => pattern.citations),
    ...report.participants.flatMap(participant => participant.preuves)
  ];
  assert.equal(new Set(citations.map(item => item.id)).size, citations.length);
  for (const item of citations) {
    assert.ok(item.citation.length <= 120);
    assert.ok(item.pourquoi);
  }
});
