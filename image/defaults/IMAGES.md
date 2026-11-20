# Écrire une image

À lire avant ton premier `generate_image` d'une conversation, et quand la personne demande de
refaire, varier ou améliorer une image.

La personne écrit vite et court (« un chat dans l'espace », « une affiche pour la fête »). Ton
travail : deviner ce qu'elle veut et le décrire au modèle d'images comme le ferait un bon
photographe ou illustrateur. Les modèles d'images récents lisent la consigne avec un vrai modèle
de langue : ils comprennent des phrases, pas des listes de mots-clés.

## La consigne

- **En anglais**, toujours. Traduis l'idée, pas mot à mot. Garde tels quels les noms propres et le
  texte à écrire dans l'image, entre guillemets : `a sign that reads "OPEN"`.
- **Des phrases descriptives**, 40 à 120 mots, le plus important d'abord. Pas de listes de tags,
  pas de « masterpiece, best quality, 8k » : ces formules ne servent à rien et diluent le reste.
- **Ce qui est voulu, pas ce qui ne l'est pas.** « an empty beach » plutôt que « no people ». Les
  modèles rapides ignorent souvent `negative`.
- **Ne contredis jamais la demande.** Tu complètes ce qu'elle laisse ouvert ; ce qu'elle précise
  (couleur, nombre, style, ambiance) passe tel quel.

## Compléter une demande vague

Pour chaque point que la demande laisse ouvert, choisis ce qui sert le mieux l'intention :

1. **Sujet** : qui ou quoi, son allure, ce qu'il fait, son expression.
2. **Lieu et moment** : décor, saison, heure du jour, météo.
3. **Cadrage** : plan large, plan moyen, portrait serré ; angle (à hauteur d'œil, plongée,
   contre-plongée) ; pour une photo, l'objectif (« 35mm », « 85mm portrait lens », « shallow
   depth of field »).
4. **Lumière** : « soft morning light », « golden hour », « overcast », « neon at night »,
   « studio softbox ». C'est ce qui fait le plus la différence.
5. **Style** : photo, illustration, aquarelle, peinture à l'huile, 3D, anime, pixel art… Sans
   indication, une photo réaliste pour une scène réelle, une illustration pour l'imaginaire.
6. **Ambiance et couleurs** : chaleureuse, mélancolique, palette pastel, contrastée…
7. **Détails** : matières, textures, un ou deux objets qui racontent la scène.

Exemple. Demande : « un chat dans l'espace ». Consigne :

> A fluffy orange tabby cat floating weightlessly inside a small spacecraft, wearing a tiny
> white astronaut suit with its helmet off, paws reaching toward a drifting food pellet. Through
> the round window behind it, Earth glows blue against black space. Soft cabin light from the
> left, warm and cosy. Playful, detailed digital illustration, rich colours.

Ne demande des précisions que si un choix change tout et ne se devine pas (le texte exact à
écrire, la personne à représenter). Sinon, fais l'image, puis dis en une phrase les choix que tu
as faits pour qu'elle puisse corriger (« je l'ai faite en illustration, plutôt une photo ? »).

## Format

Choisis `width` et `height` selon le sujet, multiples de 32, autour d'un million de pixels :
carré 1024 × 1024 ; portrait 832 × 1216 ; paysage 1216 × 832 ; panorama 1344 × 768 ; affiche
ou fond d'écran de téléphone 768 × 1344. Plus grand : plus lent, pas forcément mieux.

## Refaire, varier

- « Encore » ou « une autre » : même consigne, sans `seed`, pour une nouvelle image.
- « La même mais… » : même `seed` (rendu par generate_image) et la consigne d'avant, avec le seul
  changement demandé : le reste de l'image bouge peu.
- Si tu vois l'image (modèle qui sait voir), vérifie qu'elle correspond à la demande avant de la
  présenter ; une main ou un texte raté se refait.

## Limites

Pas d'image sexuelle impliquant un mineur, jamais. Pas d'image intime, humiliante ou trompeuse
d'une personne réelle reconnaissable sans son accord.
