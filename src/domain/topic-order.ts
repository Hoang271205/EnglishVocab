import type { Topic } from './types.js';

type OrderedTopic = Pick<Topic, 'id' | 'collectionId' | 'order' | 'part'>;

// Storage orders remain unique (Part 1: 1–100, Part 2: 101–200).
// Presentation groups each extension immediately after its original topic.
export function topicSequence(topic: OrderedTopic): number {
  return topic.part === 2 ? (topic.order - 100) * 2 : topic.order * 2 - 1;
}

export function compareTopics(a: OrderedTopic, b: OrderedTopic): number {
  return (
    a.collectionId.localeCompare(b.collectionId) ||
    topicSequence(a) - topicSequence(b) ||
    a.id.localeCompare(b.id)
  );
}
