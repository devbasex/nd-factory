import { createContext } from "react";

// SaaS オーナーから自分を外したか。外した直後の移り先を決める
export const SaasLeftContext = createContext<{ left: boolean }>({ left: false });
