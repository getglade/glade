/** What a provider module's setup gets: its entry's name and its `config` from Glade's config. */
export interface ProviderContext {
  name: string;
  config: Record<string, unknown>;
}
