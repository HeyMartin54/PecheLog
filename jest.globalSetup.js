// Les tests tournent dans le fuseau du pêcheur (Québec), quel que soit celui de
// la machine : les regroupements par journée et par heure se font en heure
// LOCALE, et un fuseau UTC masquerait justement les erreurs de ce genre.
// Défini ici (avant le démarrage des tests) : le changer dans un fichier de
// test n'a aucun effet.
module.exports = async () => {
  process.env.TZ = 'America/Toronto';
};
