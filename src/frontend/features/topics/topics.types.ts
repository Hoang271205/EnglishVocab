import type { Progress, SharedCollectionId } from '../../../domain/types';

export type VocabularyCollection = SharedCollectionId;

export type { TopicSummary } from '../../../domain/types';

export interface ProgressResponse {
  progress: Array<
    Progress & {
      reviewEnabled: boolean;
    }
  >;
}
