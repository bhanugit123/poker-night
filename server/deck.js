'use strict';
const crypto = require('crypto');

const RANKS = '23456789TJQKA';
const SUITS = 'shdc';
const SUIT_SYMBOLS = { s: '♠', h: '♥', d: '♦', c: '♣' };

/** A fresh 52-card deck, shuffled with a cryptographically secure Fisher–Yates shuffle. */
function newDeck() {
  const deck = [];
  for (const r of RANKS) for (const s of SUITS) deck.push(r + s);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function cardText(card) {
  const r = card[0] === 'T' ? '10' : card[0];
  return r + SUIT_SYMBOLS[card[1]];
}

module.exports = { newDeck, cardText, RANKS, SUITS };
