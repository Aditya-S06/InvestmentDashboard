export const DESK_AGENT_LABELS: Record<string, string> = {
  market: 'Market analyst', social: 'Social analyst', news: 'News analyst', fundamentals: 'Fundamentals analyst',
  memory: 'Memory log', bull: 'Bull researcher', bear: 'Bear researcher', research_manager: 'Research manager',
  trader: 'Trader', risky: 'Aggressive risk analyst', safe: 'Conservative risk analyst', neutral: 'Neutral risk analyst',
  portfolio_manager: 'Portfolio manager',
};
export const deskAgentLabel = (agent: string) => DESK_AGENT_LABELS[agent] ?? agent.replace(/_/g, ' ');

export const DESK_PHASES = [
  { id: 'analysts', label: 'Analysts', description: 'Selected analysts gather evidence in parallel. Prior lessons are prepared before debate begins.' },
  { id: 'debate', label: 'Debate', description: 'Bull and bear researchers challenge the evidence and test competing interpretations.' },
  { id: 'research_manager', label: 'Research Manager', description: 'The research manager weighs the debate and develops a research thesis.' },
  { id: 'trader', label: 'Trader', description: 'The trader turns the thesis into a simulated proposal with entry, sizing and exit considerations.' },
  { id: 'risk', label: 'Risk', description: 'Aggressive, conservative and neutral analysts examine the proposal’s risks.' },
  { id: 'portfolio_manager', label: 'Portfolio Manager', description: 'The portfolio manager weighs the risk discussion and writes the final research signal.' },
] as const;
